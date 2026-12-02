/**
 * backend/modules/ventas/pos/service.js
 *
 * Lógica de negocio del módulo POS. NO conoce req/res. Recibe DTOs planos
 * (validados por controller) + reqMeta (ip/ua para audit) + user.
 *
 * Owns:
 *   - verifyPin: timing-safe equal + audit trail.
 *   - totalLinea/efectivoUnitario: cálculo monetario sequential discounts.
 *   - expandirLineaAComponentes: BOM expansion (bundle/producto/linked).
 *   - procesarVentaPOS: flow completo del POST /pos/venta (gates, transaction,
 *     snapshot, NCF, stock post-commit, reservas para cotización).
 *   - procesarFacturaManual: factura manual desde lineas[productoId] con
 *     stock atómico DENTRO de la transacción (no post-commit).
 *
 * Factory: createPosService({ repo, auditReq, generarSiguienteCodigo,
 *   persistirVerifyHash, crypto })
 *
 * CRÍTICO — Cyber Neo:
 * - PIN compare: crypto.timingSafeEqual sobre buffers padeados a 16 bytes.
 *   Misma longitud constante para todos los inputs → timing attack imposible.
 * - Stock deduction: vía repo.deducirStockAtomico (UPDATE ... RETURNING).
 * - Descuento PIN gate: opera sobre descEfectivoPct = max(globalPct, montoComoPct).
 *   PIN solo se valida AL EMITIR — la pre-validación /verificar-pin no
 *   reemplaza esta segunda barrera (defense in depth).
 */

const crypto = require('crypto');
const { assertCondicionesPagoCompatibles, desglosarItbis } = require('../_lib');

/**
 * Opciones de las transacciones interactivas que emiten documentos.
 *
 * POR QUÉ: los defaults de Prisma son timeout 5s / maxWait 2s, y estas
 * transacciones NO son cortas — dentro corren la reserva de NCF, el insert de
 * la factura con sus líneas, y DESPUÉS un UPDATE atómico de stock MÁS un
 * movimiento de kardex con hash-chain POR CADA artículo (el hash-chain lee el
 * movimiento anterior del mismo producto, así que son 2 roundtrips por línea).
 *
 * Contra Supabase, con ~0.9s de latencia por roundtrip, una factura de 14
 * líneas rebasa los 5s y Prisma aborta con "Transaction not found. Transaction
 * ID is invalid..." — un error opaco que no menciona el timeout y que tumba la
 * emisión completa. Se detectó facturando COT-000220 + COT-000221 juntas.
 *
 * 30s cubre con holgura una factura grande en el peor caso de latencia; el
 * riesgo de mantener locks más tiempo se prefiere a perder la venta. maxWait
 * 10s evita que un pico de concurrencia rechace la transacción antes de nacer.
 */
const TX_OPTS = {
  timeout: Number(process.env.POS_TX_TIMEOUT_MS ?? 30_000),
  maxWait: Number(process.env.POS_TX_MAX_WAIT_MS ?? 10_000),
};

class PosError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code   = code;
    if (extra) this.extra = extra;
  }
}

// ─── Cálculos monetarios (puros) ──────────────────────────────────────────
function efectivoUnitario(pu, pct, monto) {
  const afterPct = pu * (1 - pct / 100);
  return Math.round(Math.max(0, afterPct - monto) * 100) / 100;
}

function totalLinea(pu, pct, monto, cant) {
  return Math.round(efectivoUnitario(pu, pct, monto) * cant * 100) / 100;
}

function createPosService(deps) {
  const { repo, auditReq, generarSiguienteCodigo, persistirVerifyHash, bomService, ownerAlerts } = deps;
  if (!repo)                                          throw new Error('createPosService: repo required');
  if (typeof auditReq !== 'function')                 throw new Error('createPosService: auditReq required');
  if (typeof generarSiguienteCodigo !== 'function')   throw new Error('createPosService: generarSiguienteCodigo required');
  if (typeof persistirVerifyHash !== 'function')      throw new Error('createPosService: persistirVerifyHash required');
  if (!bomService || typeof bomService.expandirLineaAComponentes !== 'function') {
    throw new Error('createPosService: bomService.expandirLineaAComponentes required (shared/services/bom-expansion.service)');
  }

  function _fakeReqForAudit(reqMeta, user) {
    return {
      headers: {
        'x-forwarded-for': reqMeta?.ip ?? null,
        'user-agent':      reqMeta?.ua ?? null,
      },
      socket: { remoteAddress: reqMeta?.ip ?? null },
      user:   user ?? null,
    };
  }

  // ─── /pos/verificar-pin ──────────────────────────────────────────────────
  /**
   * Compara el PIN del cajero contra el PIN configurado en EmpresaPerfil
   * usando timingSafeEqual. Padding a 16 bytes garantiza longitud constante
   * — el atacante no puede inferir el largo del PIN real.
   */
  async function verifyPin({ pin }, reqMeta, user) {
    const empCfg = await repo.findEmpresaPinOnly();
    const pinReal = empCfg?.pinSupervisor ?? '1234';
    const a = Buffer.from(pin.padEnd(16, '\0'));
    const b = Buffer.from(String(pinReal).padEnd(16, '\0'));
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!ok) {
      auditReq('pos:pin_invalid', _fakeReqForAudit(reqMeta, user));
      throw new PosError(401, 'PIN_INVALID', 'PIN inválido.', { valid: false });
    }
    auditReq('pos:pin_ok', _fakeReqForAudit(reqMeta, user));
    return { status: 200, body: { valid: true } };
  }

  // BOM expansion centralizado en shared/services/bom-expansion.service.js
  // (Fase 2.4). pos y ordenes lo consumen para eliminar duplicación.
  const expandirLineaAComponentes = (linea, tx) => bomService.expandirLineaAComponentes(linea, tx);

  // ─── /pos/venta ──────────────────────────────────────────────────────────
  /**
   * Composición de descripción para snapshot fiel al PDF. Si el ItemCatalogo
   * trae descripcion estructurada {v:1,...} la pasa íntegra (renderer la
   * reconoce). Si es string legacy, prepende título en bold markdown.
   */
  function _composeDesc(titulo, descripcion) {
    const desc = (descripcion ?? '').trim();
    if (!desc) return titulo;
    if (desc.length > 1 && desc[0] === '{') {
      try {
        const obj = JSON.parse(desc);
        if (obj && obj.v === 1) {
          if (!obj.titulo || !obj.titulo.trim()) obj.titulo = titulo;
          return JSON.stringify(obj);
        }
      } catch { /* fall through */ }
    }
    return `**${titulo}**\n${desc}`;
  }

  /**
   * Pre-flight: chequea stock disponible vs cantidad requerida (post
   * expansión de bundles). Si insuficiente, lanza STOCK_INSUFICIENTE.
   * Solo aplica a facturas reales (cotizaciones reservan, no consumen).
   */
  async function _gateStockPreFlight({ lineas, esCotizacion, _prodGate, _itemFullMap }) {
    if (esCotizacion) return;
    const _stockMapDirect = Object.fromEntries(_prodGate.map(p => [p.id, p]));
    const requeridos    = {};
    const nombresPorPid = {};
    for (const l of lineas) {
      if (l.productoId) {
        const p = _stockMapDirect[l.productoId];
        if (!p || p.tipoItem === 'SERVICIO') continue;
        requeridos[p.id]    = (requeridos[p.id] ?? 0) + l.cantidad;
        nombresPorPid[p.id] = p.nombre;
      } else if (l.itemCatalogoId) {
        const it = _itemFullMap[l.itemCatalogoId];
        if (!it) continue;
        if (it.esBundle && Array.isArray(it.componentes) && it.componentes.length > 0) {
          for (const c of it.componentes) {
            if (!c.producto || c.producto.tipoItem === 'SERVICIO') continue;
            const cantTotal = c.cantidad * l.cantidad;
            requeridos[c.productoId]    = (requeridos[c.productoId] ?? 0) + cantTotal;
            nombresPorPid[c.productoId] = c.producto.nombre;
          }
        } else if (it.productoId && it.producto?.tipoItem !== 'SERVICIO') {
          requeridos[it.productoId]    = (requeridos[it.productoId] ?? 0) + l.cantidad;
          nombresPorPid[it.productoId] = it.producto?.nombre ?? it.nombre;
        }
      }
    }
    const pidsRequeridos = Object.keys(requeridos).map(Number);
    if (pidsRequeridos.length === 0) return;
    const stockActuales = await repo.findStockActualForProductos(pidsRequeridos);
    for (const p of stockActuales) {
      const req = requeridos[p.id];
      if (Number(p.stockActual) < req) {
        throw new PosError(422, 'STOCK_INSUFICIENTE',
          `Stock insuficiente para "${p.nombre}". Disponible: ${p.stockActual}, requerido: ${req} (incluye expansión de bundles).`,
          { productoId: p.id });
      }
    }
  }

  /**
   * PIN supervisor gate. Compara descuento efectivo (max entre % global y
   * monto-como-pct) contra maxDescuentoCajero. Si excede y el cajero no es
   * owner, exige PIN supervisor. Audita ambos resultados.
   */
  async function _gatePinSupervisor({ descuentoGlobalPct, descuentoGlobalMonto, lineas,
                                     _pMapGate, _iMapGate, puedeOverridePrecio, isOwner,
                                     pinSupervisor, esCotizacion, reqMeta, user }) {
    const empCfg = await repo.findEmpresaPosConfig();
    const maxDescuentoCajero = Number(empCfg?.maxDescuentoCajero ?? 15);

    let _subtotalBrutoGate = 0;
    for (const l of lineas) {
      const precioBase = l.productoId
        ? (puedeOverridePrecio && l.precioUnitario != null ? Number(l.precioUnitario) : (_pMapGate[l.productoId] ?? 0))
        : (puedeOverridePrecio && l.precioUnitario != null ? Number(l.precioUnitario) : (_iMapGate[l.itemCatalogoId] ?? 0));
      _subtotalBrutoGate += totalLinea(precioBase, l.descuentoPorcentaje ?? 0, l.descuentoMonto ?? 0, l.cantidad);
    }
    const _descMontoEfectivo = _subtotalBrutoGate > 0 ? Math.min(descuentoGlobalMonto, _subtotalBrutoGate) : 0;
    const _descMontoComoPct  = _subtotalBrutoGate > 0 ? (_descMontoEfectivo / _subtotalBrutoGate) * 100 : 0;
    const descEfectivoPct    = Math.max(descuentoGlobalPct, _descMontoComoPct);

    if (isOwner || esCotizacion || descEfectivoPct <= maxDescuentoCajero) return;

    const pinReal = empCfg?.pinSupervisor ?? '1234';
    if (!pinSupervisor || pinSupervisor !== pinReal) {
      auditReq('pos:descuento_pin_fail', _fakeReqForAudit(reqMeta, user), {
        descuentoPctEfectivo: descEfectivoPct.toFixed(2), max: maxDescuentoCajero,
      });
      await repo.crearAuditCaja({
        tipo:       'descuento_rechazado',
        empleadoId: user?.sub ?? null,
        descPct:    Math.round(descEfectivoPct * 100) / 100,
        detalle:    `Cajero intentó descuento efectivo ${descEfectivoPct.toFixed(2)}% (límite ${maxDescuentoCajero}%) sin PIN válido`,
        ip:         reqMeta?.ip,
        ua:         String(reqMeta?.ua ?? '').slice(0, 200),
      }).catch(() => {});
      throw new PosError(403, 'PIN_REQUIRED',
        `Descuento efectivo ${descEfectivoPct.toFixed(2)}% excede ${maxDescuentoCajero}%. Requiere PIN de supervisor.`);
    }
    auditReq('pos:descuento_pin_ok', _fakeReqForAudit(reqMeta, user), {
      descuentoPctEfectivo: descEfectivoPct.toFixed(2), max: maxDescuentoCajero,
    });
    await repo.crearAuditCaja({
      tipo:       'descuento_pin',
      empleadoId: user?.sub ?? null,
      descPct:    Math.round(descEfectivoPct * 100) / 100,
      detalle:    `PIN supervisor validó descuento efectivo ${descEfectivoPct.toFixed(2)}% (límite ${maxDescuentoCajero}%)`,
      ip:         reqMeta?.ip,
      ua:         String(reqMeta?.ua ?? '').slice(0, 200),
    }).catch(() => {});

    // Mejora #5 — Owner Alert si el descuento PIN supera un umbral alto
    // (default 20%). Indica patrón potencialmente sospechoso aunque el PIN
    // sea correcto — el supervisor mismo podría estar habilitado en algún
    // esquema de fraude. Severity escala con el porcentaje.
    if (ownerAlerts) {
      const UMBRAL_ALERTA = Number(process.env.OWNER_ALERT_DESCUENTO_PCT ?? 20);
      if (descEfectivoPct >= UMBRAL_ALERTA) {
        ownerAlerts.tryEmit({
          tipo:         'descuento.alto',
          severity:     descEfectivoPct >= UMBRAL_ALERTA * 2 ? 'critical' : 'warn',
          resourceType: 'pos-venta',
          payload: {
            descuentoPctEfectivo: Math.round(descEfectivoPct * 100) / 100,
            maxDescuentoCajero,
            umbralAlertaPct:      UMBRAL_ALERTA,
            subtotalBruto:        Math.round(_subtotalBrutoGate * 100) / 100,
            esCotizacion,
          },
          user, reqMeta,
        });
      }
    }
  }

  /** Flow completo POST /pos/venta. */
  async function procesarVentaPOS(dto, user, reqMeta, deps) {
    const { prisma } = deps;
    const permisos    = Array.isArray(user?.permisos) ? user.permisos : [];
    const permReq     = dto.esCotizacion ? 'pos:cotizar' : 'pos:facturar';
    if (!permisos.includes('sistema:owner') && !permisos.includes(permReq)) {
      throw new PosError(403, 'PERM_DENIED', `Se requiere permiso "${permReq}".`);
    }
    const puedeOverridePrecio = permisos.includes('sistema:owner') || permisos.includes('pos:override_precio');
    const isOwner             = permisos.includes('sistema:owner');

    const _pidsForGate = [...new Set(dto.lineas.filter(l => l.productoId).map(l => l.productoId))];
    const _iidsForGate = [...new Set(dto.lineas.filter(l => l.itemCatalogoId).map(l => l.itemCatalogoId))];
    const [_prodGate, _itemGate] = await Promise.all([
      repo.findProductosForGate(_pidsForGate),
      repo.findItemCatalogosForGate(_iidsForGate),
    ]);
    const _pMapGate    = Object.fromEntries(_prodGate.map(p => [p.id, Number(p.precio)]));
    const _iMapGate    = Object.fromEntries(_itemGate.map(i => [i.id, Number(i.precio)]));
    const _itemFullMap = Object.fromEntries(_itemGate.map(i => [i.id, i]));

    await _gateStockPreFlight({ lineas: dto.lineas, esCotizacion: dto.esCotizacion, _prodGate, _itemFullMap });

    await _gatePinSupervisor({
      descuentoGlobalPct:   dto.descuentoGlobalPct,
      descuentoGlobalMonto: dto.descuentoGlobalMonto,
      lineas:               dto.lineas,
      _pMapGate, _iMapGate, puedeOverridePrecio, isOwner,
      pinSupervisor: dto.pinSupervisor,
      esCotizacion:  dto.esCotizacion,
      reqMeta, user,
    });

    const factura = await prisma.$transaction(async (tx) => {
      const cliente = await repo.findClienteByIdTx(tx, dto.clienteId);
      if (!cliente) throw new PosError(404, 'CLIENTE_NOT_FOUND', 'Cliente no encontrado en la base de datos.');

      // Hardening: prohibir ocultar Forma de Pago en venta a crédito.
      // Helper compartido vive en modules/ventas/_lib.js (reutilizado por
      // procesarFacturaManual y carrito/checkout).
      assertCondicionesPagoCompatibles(cliente, dto.condicionesOverride, {
        esCotizacion: dto.esCotizacion,
        errorClass:   PosError,
      });

      const itemIds = [...new Set(dto.lineas.filter(l => l.itemCatalogoId).map(l => l.itemCatalogoId))];
      const prodIds = [...new Set(dto.lineas.filter(l => l.productoId).map(l => l.productoId))];
      const [items, prods] = await Promise.all([
        repo.findItemCatalogosForCreateTx(tx, itemIds),
        repo.findProductosForCreateTx(tx, prodIds),
      ]);
      const iMap = Object.fromEntries(items.map(i => [i.id, i]));
      const pMap = Object.fromEntries(prods.map(p => [p.id, p]));
      for (const l of dto.lineas) {
        if (l.itemCatalogoId && !iMap[l.itemCatalogoId]) throw new PosError(404, 'ITEM_NOT_FOUND', `Item catálogo ${l.itemCatalogoId} no encontrado.`);
        if (l.productoId     && !pMap[l.productoId])     throw new PosError(404, 'PROD_NOT_FOUND', `Producto ${l.productoId} no encontrado.`);
      }

      const lineasEnriquecidas = dto.lineas.map(l => {
        if (l.productoId) {
          const p = pMap[l.productoId];
          const pu = (puedeOverridePrecio && l.precioUnitario != null) ? Number(l.precioUnitario) : Number(p.precio);
          return {
            descripcion: _composeDesc(p.nombre, p.descripcion),
            cantidad: l.cantidad, precioUnitario: pu,
            productoId:  p.id,
            descuentoPorcentaje: l.descuentoPorcentaje ?? 0,
            descuentoMonto:      l.descuentoMonto ?? 0,
            _isProducto: true,
          };
        }
        const item = iMap[l.itemCatalogoId];
        const pu = (puedeOverridePrecio && l.precioUnitario != null) ? Number(l.precioUnitario) : Number(item.precio);
        return {
          descripcion: _composeDesc(item.nombre, item.descripcion),
          cantidad: l.cantidad, precioUnitario: pu,
          productoId:  item.productoId ?? null,
          descuentoPorcentaje: l.descuentoPorcentaje ?? 0,
          descuentoMonto:      l.descuentoMonto ?? 0,
        };
      });
      const subtotalBruto = Math.round(lineasEnriquecidas.reduce((s, l) => s + totalLinea(l.precioUnitario, l.descuentoPorcentaje, l.descuentoMonto, l.cantidad), 0) * 100) / 100;
      const globalDesc    = dto.descuentoGlobalPct > 0
        ? Math.round(subtotalBruto * (dto.descuentoGlobalPct / 100) * 100) / 100
        : Math.min(dto.descuentoGlobalMonto, subtotalBruto);
      const subtotal = Math.round((subtotalBruto - globalDesc) * 100) / 100;
      const itbisAmt = dto.applyItbis ? Math.round(subtotal * 0.18 * 100) / 100 : 0;
      const total    = Math.round((subtotal + itbisAmt) * 100) / 100;

      let ncf = null, noFactura, tipoNcf = 'Consumidor Final', estado;
      if (dto.esCotizacion) {
        noFactura = await generarSiguienteCodigo('cotizacion', tx);
        estado    = 'Borrador';
      } else {
        // tipoNcf es el del cliente (single source of truth, ya derivado por
        // el CRM: SRL/SA/EIRL/SAS → "Crédito Fiscal" B01, etc.). Override
        // explícito desde el dto solo si viene. NUNCA derivar de tipoEmpresa
        // con lista parcial — y el string DEBE coincidir con ConfiguracionNCF
        // ("Crédito Fiscal", no "Fiscal").
        tipoNcf = dto.tipoNcf || cliente.tipoNcf || 'Consumidor Final';
        const row = await repo.nextNcfSeqTx(tx, tipoNcf);
        if (!row) throw new PosError(422, 'NCF_DEPLETED', `Sin secuencia NCF para "${tipoNcf}". Verifica Config NCF.`);
        ncf       = `${row.prefijo}${String(row.secuenciaActual).padStart(8, '0')}`;
        noFactura = await generarSiguienteCodigo('factura', tx);
        estado    = 'Emitida';
      }

      // Validación cobro mixto: suma de pagos === total (±0.01).
      let pagosValidados = null;
      if (!dto.esCotizacion && Array.isArray(dto.pagos) && dto.pagos.length > 0) {
        const suma = dto.pagos.reduce((s, p) => s + Number(p.monto), 0);
        if (Math.abs(suma - total) > 0.01) {
          throw new PosError(400, 'PAGOS_MISMATCH',
            `Suma de pagos (RD$ ${suma.toFixed(2)}) no coincide con total (RD$ ${total.toFixed(2)}).`);
        }
        pagosValidados = dto.pagos.map(p => ({ metodo: p.metodo, monto: Number(p.monto), refer: p.refer ?? null }));
      }

      const notasFinales = (dto.notasOverride !== undefined)
        ? (dto.notasOverride === '' ? null : dto.notasOverride)
        : (dto.esCotizacion
            ? `Cotización POS (catálogo) — ${dto.lineas.length} línea(s)`
            : `Factura POS (catálogo) — ${dto.lineas.length} línea(s)`);

      return repo.crearFacturaPos(tx, {
        noFactura, clienteId: cliente.id, estado, subtotal, itbis: itbisAmt, total,
        ncf, tipoNcf, esCotizacion: dto.esCotizacion,
        empleadoId:  user?.sub ?? null,
        pagos:       pagosValidados,
        notas:       notasFinales,
        condiciones: dto.condicionesOverride ?? {},
        fechaVence:  dto.diasVence > 0 ? new Date(Date.now() + dto.diasVence * 86_400_000) : null,
        lineas:      { createMany: { data: lineasEnriquecidas.map(({ _isProducto, ...rest }) => rest) } },
      });
    }, TX_OPTS);

    await persistirVerifyHash(factura);
    auditReq(dto.esCotizacion ? 'cotizacion:crear' : 'factura:pos_catalogo', _fakeReqForAudit(reqMeta, user), {
      facturaId: factura.id, total: Number(factura.total),
    });

    // Mejora #4 — primer evento del hash-chain para cotizaciones recién creadas.
    // No bloquea la operación si falla (auditoría post-hoc).
    if (dto.esCotizacion && deps.cotEventoSvc) {
      try {
        await deps.cotEventoSvc.appendEvento({
          cotizacionId: factura.id,
          accion: 'crear',
          snapshot: deps.cotEventoSvc.snapshotFromFactura(factura),
          user, reqMeta,
        });
      } catch (e) { console.error('[COT EVENTO crear]', e.message); }
    }

    // Post-commit: reservas (cotización) o stock deduction (factura real).
    if (dto.esCotizacion) {
      try {
        const catIds = [...new Set(dto.lineas.filter(l => l.itemCatalogoId).map(l => l.itemCatalogoId))];
        const linkMap = await repo.findItemCatalogoLinkMap(catIds);
        const exp = new Date(Date.now() + 72 * 3600_000);
        const reservas = dto.lineas
          .map(l => ({
            productoId: l.productoId ?? linkMap[l.itemCatalogoId] ?? null,
            cantidad:   l.cantidad,
          }))
          .filter(r => r.productoId)
          .map(r => ({
            productoId: r.productoId, cantidad: r.cantidad,
            facturaId:  factura.id, expiraEn: exp,
            motivo:     `Cotización ${factura.noFactura}`,
          }));
        await repo.crearReservasInventario(reservas);
      } catch (e) { console.error('[RESERVA]', e.message); }
    } else {
      try {
        const aDescontar = {};
        for (const l of dto.lineas) {
          const comps = await expandirLineaAComponentes(l);
          for (const c of comps) {
            aDescontar[c.productoId] = (aDescontar[c.productoId] ?? 0) + c.cantidad;
          }
        }
        for (const [pidStr, cant] of Object.entries(aDescontar)) {
          const pid = Number(pidStr);
          const row = await repo.deducirStockAtomico(pid, cant);
          if (!row) {
            console.error(`[POS] STOCK DRIFT producto ${pid} - venta facturada SIN deducción. Factura ${factura.noFactura}`);
            await repo.crearAuditCaja({
              tipo:       'stock_drift',
              empleadoId: user?.sub ?? null,
              facturaId:  factura.id,
              detalle:    `Stock drift productoId=${pid} cantidad=${cant} (post-bundle expansion) — investigar reconciliación.`,
              ip:         reqMeta?.ip,
              ua:         String(reqMeta?.ua ?? '').slice(0, 200),
            }).catch(() => {});
            continue;
          }
          await repo.crearKardexSalida(pid, cant);
          // M4: emit SSE para refrescar badges del POS en otros cajeros.
          // row.stockActual ya viene del UPDATE-RETURNING (valor real post-deduct).
          if (deps.stockHub?.emit) {
            try {
              deps.stockHub.emit({
                productoId:  pid,
                stockActual: Number(row.stockActual),
                motivo:      `venta:${factura.noFactura}`,
              });
            } catch {}
          }
        }
      } catch (e) { console.error('[POS STOCK]', e.message); }
    }

    if (!dto.esCotizacion) {
      try {
        await repo.crearAuditCaja({
          tipo:       'venta',
          empleadoId: user?.sub ?? null,
          facturaId:  factura.id,
          monto:      Number(factura.total),
          descPct:    dto.descuentoGlobalPct || null,
          detalle:    `${factura.noFactura} · NCF ${factura.ncf ?? '—'} · ${dto.lineas.length} líneas`,
          ip:         reqMeta?.ip,
          ua:         String(reqMeta?.ua ?? '').slice(0, 200),
        });
      } catch (e) { console.error('[AUDIT CAJA]', e.message); }

      // Mejora #15: auto-crear Servicio activo para cada item del catálogo
      // con planId vinculado. Single source of truth — el cajero NO tiene
      // que crear Servicio manual desde /servicios después de facturar.
      //
      // Reglas:
      //   - Solo en facturas REALES (no cotizaciones).
      //   - Solo líneas con `itemCatalogoId` cuyo ItemCatalogo tenga planId.
      //   - Dedup por (clienteId, planId): si ya existe Servicio Activo o
      //     Pendiente, NO se duplica (evita crear N servicios al re-facturar).
      //   - Precio mensual + instalación heredados de plan.precioMensualBase /
      //     plan.precioInstalBase. Estado='Pendiente' (queda al técnico
      //     marcar Activo cuando esté instalado).
      try {
        const catIds = [...new Set(dto.lineas.filter(l => l.itemCatalogoId).map(l => l.itemCatalogoId))];
        if (catIds.length > 0 && factura.clienteId) {
          const itemsConPlan = await deps.prisma.itemCatalogo.findMany({
            where:  { id: { in: catIds }, planId: { not: null } },
            select: {
              id: true, planId: true,
              plan: { select: { id: true, sku: true, nombre: true, precioMensualBase: true, precioInstalBase: true, activo: true } },
            },
          });
          for (const item of itemsConPlan) {
            if (!item.plan?.activo) continue;
            // Dedup: si ya existe Servicio para (cliente, plan) en estado
            // no-Cancelado, lo skippeamos para no romper la relación 1-a-1
            // que el módulo Servicios espera.
            const dup = await deps.prisma.servicio.findFirst({
              where:  {
                clienteId: factura.clienteId,
                planId:    item.planId,
                estado:    { in: ['Pendiente', 'EnInstalacion', 'Activo', 'Suspendido'] },
              },
              select: { id: true, estado: true },
            });
            if (dup) {
              auditReq('pos:servicio_dedup', _fakeReqForAudit(reqMeta, user), {
                facturaId: factura.id, planId: item.planId,
                servicioExistenteId: dup.id, estado: dup.estado,
              });
              continue;
            }
            const noServicio = await generarSiguienteCodigo('servicio');
            const nuevoServicio = await deps.prisma.servicio.create({
              data: {
                noServicio,
                clienteId:         factura.clienteId,
                planId:            item.planId,
                estado:            'Pendiente',
                precioMensual:     Number(item.plan.precioMensualBase) || 0,
                precioInstalacion: Number(item.plan.precioInstalBase)  || 0,
              },
              select: { id: true, noServicio: true, planId: true },
            });
            auditReq('pos:servicio_auto_creado', _fakeReqForAudit(reqMeta, user), {
              facturaId:   factura.id,
              servicioId:  nuevoServicio.id,
              noServicio:  nuevoServicio.noServicio,
              planId:      item.planId,
              planNombre:  item.plan.nombre,
            });
          }
        }
      } catch (e) { console.error('[POS SERVICIO AUTO]', e.message); }
    }

    return { status: 201, body: factura };
  }

  // ─── /facturas/manual ────────────────────────────────────────────────────
  async function procesarFacturaManual(dto, user, reqMeta, deps) {
    const { prisma } = deps;
    const permisos = Array.isArray(user?.permisos) ? user.permisos : [];
    const puedeOverridePrecio = permisos.includes('sistema:owner') || permisos.includes('pos:override_precio');

    if (!dto.clienteId) {
      throw new PosError(400, 'CLIENTE_REQUIRED', 'clienteId es obligatorio — vincula el documento a un cliente real.');
    }

    // Declarado FUERA de la transacción a propósito: el bloque de auditoría
    // que lo consume corre después del commit. Si viviera dentro del callback
    // de $transaction sería ReferenceError en cada emisión — exactamente el
    // tipo de bug de scope que dejó el POS caído 36 días (ver _lib.js).
    let desgloseItbisMeta = null;

    const factura = await prisma.$transaction(async (tx) => {
      const cliente = await repo.findClienteByIdTx(tx, dto.clienteId);
      if (!cliente) throw new PosError(404, 'CLIENTE_NOT_FOUND', 'Cliente no encontrado en la base de datos.');

      // Hardening compartido (helper en _lib.js). Aplica al endpoint
      // /api/facturas/manual igual que a /api/pos/venta.
      assertCondicionesPagoCompatibles(cliente, dto.condicionesOverride, {
        esCotizacion: dto.esCotizacion,
        errorClass:   PosError,
      });

      const productoIds = [...new Set(dto.lineas.map(l => l.productoId).filter(Boolean))];
      const productos = await repo.findProductosForManualTx(tx, productoIds);
      const pMap = Object.fromEntries(productos.map(p => [p.id, p]));
      for (const l of dto.lineas) {
        if (l.productoId && !pMap[l.productoId]) throw new PosError(404, 'PROD_NOT_FOUND', `Producto ID ${l.productoId} no encontrado.`);
        if (!l.productoId && !l.descripcion)     throw new PosError(400, 'LINEA_INCOMPLETA', 'Línea sin productoId requiere campo descripción.');
      }

      const lineasEnriquecidas = dto.lineas.map(l => {
        if (l.productoId) {
          const p = pMap[l.productoId];
          const pu = (puedeOverridePrecio && l.precioUnitario != null) ? Number(l.precioUnitario) : Number(p.precio);
          return {
            productoId: l.productoId,
            descripcion: l.descripcion ?? p.nombre,
            cantidad: l.cantidad,
            precioUnitario: pu,
            descuentoPorcentaje: l.descuentoPorcentaje ?? 0,
            descuentoMonto:      l.descuentoMonto ?? 0,
            _tipoItem: p.tipoItem,
          };
        }
        const pu = l.precioUnitario ?? 0;
        return {
          productoId: null,
          descripcion: l.descripcion,
          cantidad: l.cantidad,
          precioUnitario: pu,
          descuentoPorcentaje: l.descuentoPorcentaje ?? 0,
          descuentoMonto:      l.descuentoMonto ?? 0,
          _tipoItem: 'SERVICIO',
        };
      });

      // Precios pactados CON ITBIS incluido: se desglosan a base imponible
      // ANTES de totalizar, repartiendo los centavos de redondeo para que el
      // total del documento cierre exacto contra lo que se le prometió al
      // cliente. Solo aplica sin descuentos de línea: mezclar un descuento con
      // el desglose haría ambiguo cuál de los dos movió el precio, así que en
      // ese caso se respeta el precio tal cual vino.
      if (dto.preciosIncluyenItbis && dto.itbis) {
        // A01 — control de acceso. Desglosar baja el precio efectivo ~15%, así
        // que es una forma de override de precio y exige el mismo permiso. Sin
        // este guard, un cajero sin `pos:override_precio` manda el flag, el
        // service ignora su precioUnitario y usa el del catálogo (que NO trae
        // ITBIS), y el desglose lo rebaja igual: descuento encubierto del 15%.
        if (!puedeOverridePrecio) {
          throw new PosError(403, 'DESGLOSE_SIN_PERMISO',
            'Desglosar ITBIS de precios con impuesto incluido requiere permiso de override de precio.');
        }
        // Y el flag solo tiene sentido si TODAS las líneas traen precio propio:
        // si alguna cae al precio de catálogo, esa se desglosaría sin deberlo.
        const sinPrecioPropio = dto.lineas.filter(l => l.precioUnitario == null).length;
        if (sinPrecioPropio > 0) {
          throw new PosError(422, 'DESGLOSE_SIN_PRECIO',
            `${sinPrecioPropio} línea(s) sin precio propio: con "precios incluyen ITBIS" cada línea debe traer su precio pactado, no el del catálogo.`);
        }
        const conDescuento = lineasEnriquecidas.some(l =>
          Number(l.descuentoPorcentaje) > 0 || Number(l.descuentoMonto) > 0);
        if (conDescuento) {
          throw new PosError(422, 'DESGLOSE_CON_DESCUENTO',
            'No se puede desglosar ITBIS en líneas que además llevan descuento. Captura el precio sin ITBIS o quita el descuento de línea.');
        }
        const d = desglosarItbis(
          lineasEnriquecidas.map(l => ({ precioConItbis: l.precioUnitario, cantidad: l.cantidad })), 0.18);
        d.lineas.forEach((dl, i) => { lineasEnriquecidas[i].precioUnitario = dl.precioUnitario; });
        desgloseItbisMeta = {
          totalPactado: d.totalPactado, exacto: d.exacto, diferencia: d.diferencia,
          ajustes: d.lineas.map(l => l.ajuste),
        };
      }

      const subtotalBruto = Math.round(lineasEnriquecidas.reduce((s, l) => s + totalLinea(l.precioUnitario, l.descuentoPorcentaje, l.descuentoMonto, l.cantidad), 0) * 100) / 100;
      const subtotal     = subtotalBruto;
      const itbisAmt     = dto.itbis ? Math.round(subtotal * 0.18 * 100) / 100 : 0;
      const total        = Math.round((subtotal + itbisAmt) * 100) / 100;

      let ncf = null, noFactura, tipoNcf = 'Consumidor Final', estado, ncfVencimiento = null;
      if (dto.esCotizacion) {
        noFactura = await generarSiguienteCodigo('cotizacion', tx);
        estado    = 'Borrador';
      } else {
        // tipoNcf del cliente (single source of truth derivado por el CRM).
        // String DEBE coincidir con ConfiguracionNCF ("Crédito Fiscal"→B01,
        // "Consumidor Final"→B02, "Régimen Especial"→B14, etc.).
        tipoNcf = dto.tipoNcf || cliente.tipoNcf || 'Consumidor Final';
        const row = await repo.nextNcfSeqTx(tx, tipoNcf);
        if (!row) throw new PosError(422, 'NCF_DEPLETED', `Sin secuencia NCF disponible para "${tipoNcf}". Verifica Configuración NCF.`);
        ncf       = `${row.prefijo}${String(row.secuenciaActual).padStart(8, '0')}`;
        // Fecha de vencimiento de la autorización NCF (DGII) — se imprime en
        // el comprobante (obligatorio para B01/B11/B15). Snapshot inmutable.
        ncfVencimiento = row.vencimiento ? new Date(row.vencimiento).toISOString() : null;
        noFactura = await generarSiguienteCodigo('factura', tx);
        estado    = 'Emitida';
      }

      // Snapshot fiscal: solo facturas reales.
      let snapshot = null;
      if (!dto.esCotizacion) {
        const empresa = await repo.findEmpresaPerfilFull(tx);
        snapshot = {
          emitidoEn: new Date().toISOString(),
          ncfVencimiento,
          empresa: empresa ? {
            razonSocial:           empresa.razonSocial,
            nombreComercial:       empresa.nombreComercial,
            rnc:                   empresa.rnc,
            registroMercantil:     empresa.registroMercantil,
            direccion:             empresa.direccion,
            sector:                empresa.sector,
            provincia:             empresa.provincia,
            telefono:              empresa.telefono,
            email:                 empresa.email,
            website:               empresa.website,
            eslogan:               empresa.eslogan,
            representanteNombre:   empresa.representanteNombre,
            representanteApellido: empresa.representanteApellido,
            representanteCargo:    empresa.representanteCargo,
            assets:                empresa.assets ?? {},
            condicionesDefault:    empresa.condicionesDefault ?? {},
          } : null,
          cliente: {
            razonSocial: cliente.razonSocial,
            noCliente:   cliente.noCliente,
            rnc:         cliente.rnc,
            cedula:      cliente.cedula,
            direccion:   cliente.direccion,
            sector:      cliente.sector,
            provincia:   cliente.provincia,
            telefono:    cliente.telefonoPrincipal ?? cliente.telefono,
            email:       cliente.email,
            tipoEmpresa: cliente.tipoEmpresa,
          },
        };
      }

      const lineaData = lineasEnriquecidas.map(({ _tipoItem, ...rest }) => rest);
      const notasFinales = dto.esCotizacion
        ? `Cotización POS — ${dto.lineas.length} línea(s)`
        : `Factura manual POS — ${dto.lineas.length} línea(s)`;

      const f = await repo.crearFacturaManual(tx, {
        noFactura, clienteId: cliente.id, estado, subtotal, itbis: itbisAmt, total,
        ncf, tipoNcf, esCotizacion: dto.esCotizacion,
        // Vínculo a la cotización origen (versión derivada con descuento).
        ...(dto.esCotizacion && dto.cotizacionOrigenId ? { cotizacionOrigenId: dto.cotizacionOrigenId } : {}),
        // Procedencia del precio: los unitarios guardados son base imponible,
        // pero se capturaron con el ITBIS incluido.
        preciosIncluyenItbis: !!desgloseItbisMeta,
        empleadoId:  user?.sub ?? null,
        snapshot,
        notas:       notasFinales,
        condiciones: {},
        fechaVence:  dto.diasVence > 0 ? new Date(Date.now() + dto.diasVence * 86_400_000) : null,
        lineas:      { createMany: { data: lineaData } },
      });

      // Atomic stock deduction DENTRO de la transacción (anti TOCTOU).
      if (!dto.esCotizacion) {
        const cantPorArticulo = {};
        for (const l of lineasEnriquecidas) {
          if (l._tipoItem !== 'SERVICIO')
            cantPorArticulo[l.productoId] = (cantPorArticulo[l.productoId] || 0) + l.cantidad;
        }
        for (const [pid, cant] of Object.entries(cantPorArticulo)) {
          const row = await repo.deducirStockAtomico(Number(pid), cant, tx);
          if (!row) {
            const p = pMap[Number(pid)];
            throw new PosError(400, 'STOCK_INSUFICIENTE',
              `Stock insuficiente para "${p.nombre}". Disponible: ${p.stockActual}, requerido: ${cant}.`);
          }
          await repo.crearKardexSalida(Number(pid), cant, tx);
        }
      }
      return f;
    }, TX_OPTS);

    await persistirVerifyHash(factura);
    auditReq(dto.esCotizacion ? 'cotizacion:crear' : 'factura:manual', _fakeReqForAudit(reqMeta, user), {
      facturaId: factura.id, ncf: factura.ncf, total: Number(factura.total), lineas: factura.lineas.length,
      ...(dto.cotizacionOrigenId ? { cotizacionOrigenId: dto.cotizacionOrigenId } : {}),
    });

    // Audit-trail de descuentos por línea. Documenta cuánto se rebajó y sobre
    // qué documento — necesario para revisar márgenes y reclamos de precio.
    const _lineasConDto = dto.lineas.filter(l => Number(l.descuentoPorcentaje ?? 0) > 0 || Number(l.descuentoMonto ?? 0) > 0);
    if (_lineasConDto.length > 0) {
      const brutoTotal = dto.lineas.reduce((s, l) => {
        const pu = l.precioUnitario != null ? Number(l.precioUnitario) : 0;
        return s + pu * l.cantidad;
      }, 0);
      const descuentoRD = Math.round((brutoTotal - Number(factura.subtotal)) * 100) / 100;
      const pcts = [...new Set(_lineasConDto.map(l => Number(l.descuentoPorcentaje ?? 0)).filter(Boolean))];
      auditReq('documento:descuento_aplicado', _fakeReqForAudit(reqMeta, user), {
        facturaId:    factura.id,
        noFactura:    factura.noFactura,
        esCotizacion: dto.esCotizacion,
        lineasConDescuento: _lineasConDto.length,
        porcentajes:  pcts,
        descuentoRD:  descuentoRD > 0 ? descuentoRD : 0,
        totalFinal:   Number(factura.total),
      });
    }

    // Audit-trail del desglose de ITBIS. Deja constancia de que los unitarios
    // guardados son base imponible derivada de un precio pactado CON impuesto,
    // y de los centavos movidos para cuadrar. `exacto:false` significa que el
    // total quedó a 1-7 centavos del pactado porque ese total no es
    // representable como base+ITBIS — se registra en vez de esconderse.
    if (desgloseItbisMeta) {
      auditReq('documento:itbis_desglosado', _fakeReqForAudit(reqMeta, user), {
        facturaId:    factura.id,
        noFactura:    factura.noFactura,
        esCotizacion: dto.esCotizacion,
        totalPactado: desgloseItbisMeta.totalPactado,
        totalFinal:   Number(factura.total),
        exacto:       desgloseItbisMeta.exacto,
        diferencia:   desgloseItbisMeta.diferencia,
        ajustes:      desgloseItbisMeta.ajustes.filter(Boolean).length,
      });
    }

    return { status: 201, body: { ...factura, ...(desgloseItbisMeta ? { desgloseItbis: desgloseItbisMeta } : {}) } };
  }

  return {
    PosError,
    totalLinea,
    efectivoUnitario,
    expandirLineaAComponentes,
    verifyPin,
    procesarVentaPOS,
    procesarFacturaManual,
  };
}

module.exports = createPosService;
module.exports.PosError = PosError;
module.exports.totalLinea = totalLinea;
module.exports.efectivoUnitario = efectivoUnitario;

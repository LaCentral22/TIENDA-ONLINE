// Azul envía aquí al cliente al terminar el pago (aprobado o declinado), con el resultado en la URL.
const U = require('./_utils');

const CAMPOS = ['OrderNumber', 'Amount', 'AuthorizationCode', 'DateTime', 'ResponseCode', 'IsoCode', 'ResponseMessage', 'ErrorDescription', 'RRN'];

module.exports = async function handler(req, res) {
  const site = U.siteUrl(req);
  const q = { ...(req.query || {}), ...(typeof req.body === 'object' && req.body ? req.body : {}) };
  const r = {};
  for (const k of [...CAMPOS, 'AuthHash', 'AzulOrderId', 'CardNumber']) r[k] = q[k] == null ? '' : String(q[k]);
  const pedidoId = r.OrderNumber.replace(/[^A-Za-z0-9-]/g, '').slice(0, 60);

  const volver = estado => {
    res.statusCode = 302;
    res.setHeader('Location', `${site}/?pago=${estado}&pedido=${encodeURIComponent(pedidoId)}`);
    res.setHeader('Cache-Control', 'no-store');
    return res.end();
  };

  try {
    const key = (process.env.AZUL_AUTH_KEY || '').trim();
    const esperado = U.azulHash(CAMPOS.map(k => r[k]).join('') + key, key);
    r.firmaValida = !!key && U.igualSeguro(esperado, r.AuthHash);

    const pedido = pedidoId ? await U.leerPedido(pedidoId) : null;
    r.montoCoincide = !!pedido && String(pedido.amountInCents) === String(Number(r.Amount));

    let estado;
    if (!r.firmaValida || !pedido || !r.montoCoincide) estado = 'error';
    else if (r.IsoCode === '00') estado = 'aprobado';
    else estado = 'declinado';

    r.estadoTexto = { aprobado: 'APROBADO ✅', declinado: 'DECLINADO ❌', error: 'NO VERIFICADO ⚠️ (revisar en el portal de Azul)' }[estado];

    // Procesar una sola vez (si el cliente recarga, no se repiten correos).
    // Una respuesta sin firma válida no bloquea el pedido: la respuesta real de Azul aún podrá procesarse.
    const primeraVez = !pedidoId ? false : (r.firmaValida ? await U.marcarProcesado(pedidoId) : true);
    if (!primeraVez) return volver(pedido && pedido.estado ? pedido.estado : estado);

    if (pedido && r.firmaValida) {
      pedido.estado = estado;
      pedido.resultado = { ...r, recibido: new Date().toISOString() };
      delete pedido.resultado.AuthHash;
      await U.guardarPedido(pedido);
    }

    // ---- Correo al dueño: RESULTADO DEL PAGO ----
    if (U.correoAdmin()) {
      await U.enviarCorreo({
        to: U.correoAdmin(),
        replyTo: pedido ? pedido.cliente.email : undefined,
        subject: `RESULTADO DEL PAGO: ${r.estadoTexto} · ${pedidoId || 'sin número'}${pedido ? ' · ' + U.rd(pedido.totalRD) : ''}`,
        html: U.marco(`Resultado del pago · ${U.esc(pedidoId)}`, `
          ${estado === 'error' ? '<p style="background:#fff4e5;padding:10px;border-radius:6px;color:#8a5300"><strong>Atención:</strong> no se pudo verificar este resultado (firma, monto o pedido no coinciden). No envíes la mercancía sin confirmarlo en el portal de Azul.</p>' : ''}
          <h3 style="font-size:15px;margin:10px 0 4px">Pago</h3>${U.bloquePago(r)}
          ${pedido ? `<h3 style="font-size:15px;margin:18px 0 4px">Cliente</h3>${U.bloqueCliente(pedido)}
          <h3 style="font-size:15px;margin:18px 0 4px">Artículos</h3>${U.tablaArticulos(pedido)}
          <p style="font-size:12px;color:#777">Pedido creado: ${U.fechaRD(pedido.creado)} · Entorno: ${pedido.entorno}</p>` : '<p>No se encontró el pedido en la base de datos.</p>'}`)
      });
    }

    // ---- Correo al cliente ----
    if (pedido && estado === 'aprobado') {
      await U.enviarCorreo({
        to: pedido.cliente.email,
        replyTo: U.correoAdmin() || undefined,
        subject: `Confirmación de tu pedido ${pedidoId} · La Central Moda`,
        html: U.marco(`¡Gracias por tu compra, ${U.esc(pedido.cliente.nombre.split(' ')[0])}!`, `
          <p>Tu pago fue <strong style="color:#1d7a35">aprobado</strong> y tu pedido está confirmado. Te escribiremos a este correo para coordinar la entrega.</p>
          <table style="width:100%;font-size:14px;line-height:1.6;margin:10px 0">
            <tr><td style="color:#777;width:170px">Número de pedido</td><td><strong>${U.esc(pedidoId)}</strong></td></tr>
            <tr><td style="color:#777">Fecha</td><td>${U.fechaRD(pedido.creado)}</td></tr>
            <tr><td style="color:#777">Comercio</td><td>LA CENTRAL MODA · www.lacentralmoda.online</td></tr>
            <tr><td style="color:#777">Tipo de transacción</td><td>Venta</td></tr>
            <tr><td style="color:#777">Monto cobrado</td><td><strong>${U.rd(pedido.totalRD)}</strong> (Pesos Dominicanos)</td></tr>
            <tr><td style="color:#777">Código de autorización</td><td>${U.esc(r.AuthorizationCode)}</td></tr>
            ${r.CardNumber ? `<tr><td style="color:#777">Tarjeta</td><td>${U.esc(r.CardNumber)}</td></tr>` : ''}
          </table>
          <h3 style="font-size:15px;margin:18px 0 4px">Tu pedido</h3>${U.tablaArticulos(pedido)}
          <h3 style="font-size:15px;margin:18px 0 4px">Envío a</h3>
          <p style="margin:0;line-height:1.6">${U.esc(pedido.cliente.nombre)}<br>${U.esc(pedido.cliente.direccion)}<br>${U.esc(pedido.cliente.provincia)}</p>
          <p style="margin-top:20px;font-size:13px;color:#777">Guarda este correo como comprobante. Si tienes alguna pregunta, responde a este mensaje indicando tu número de pedido. Puedes cancelar sin costo antes del despacho, y solicitar cambios o devoluciones dentro de los 15 días siguientes a la entrega.</p>`)
      });
    } else if (pedido && estado === 'declinado') {
      await U.enviarCorreo({
        to: pedido.cliente.email,
        replyTo: U.correoAdmin() || undefined,
        subject: `Tu pago no se completó · Pedido ${pedidoId}`,
        html: U.marco('Tu pago no se completó', `
          <p>Hola ${U.esc(pedido.cliente.nombre.split(' ')[0])}, el banco no aprobó el pago de tu pedido <strong>${U.esc(pedidoId)}</strong> por ${U.rd(pedido.totalRD)}.</p>
          ${r.ResponseMessage ? `<p style="color:#777">Respuesta: ${U.esc(r.ResponseMessage)}</p>` : ''}
          <p>No se realizó ningún cargo. Puedes intentarlo de nuevo con otra tarjeta desde <a href="${site}" style="color:#9a7b1c">nuestra tienda</a>, o responder a este correo si necesitas ayuda.</p>`)
      });
    }

    return volver(estado);
  } catch (err) {
    console.error(err);
    return volver('error');
  }
};

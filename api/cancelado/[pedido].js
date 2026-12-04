// Azul envía aquí al cliente cuando pulsa "Cancelar" en la página de pago.
const U = require('../_utils');

module.exports = async function handler(req, res) {
  const site = U.siteUrl(req);
  const pedidoId = String((req.query && req.query.pedido) || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 60);
  try {
    const pedido = pedidoId ? await U.leerPedido(pedidoId) : null;
    if (pedido && pedido.estado === 'pendiente' && await U.marcarProcesado(pedidoId)) {
      pedido.estado = 'cancelado';
      pedido.cancelado = new Date().toISOString();
      await U.guardarPedido(pedido);
      if (U.correoAdmin()) {
        await U.enviarCorreo({
          to: U.correoAdmin(),
          replyTo: pedido.cliente.email,
          subject: `RESULTADO DEL PAGO: CANCELADO POR EL CLIENTE · ${pedidoId} · ${U.rd(pedido.totalRD)}`,
          html: U.marco(`Pago cancelado · ${U.esc(pedidoId)}`, `
            <p>El cliente salió de la página de pago de Azul sin pagar. No se realizó ningún cargo.</p>
            <h3 style="font-size:15px;margin:18px 0 4px">Cliente</h3>${U.bloqueCliente(pedido)}
            <h3 style="font-size:15px;margin:18px 0 4px">Artículos</h3>${U.tablaArticulos(pedido)}`)
        });
      }
    }
  } catch (err) {
    console.error(err);
  }
  res.statusCode = 302;
  res.setHeader('Location', `${site}/?pago=cancelado&pedido=${encodeURIComponent(pedidoId)}`);
  res.setHeader('Cache-Control', 'no-store');
  return res.end();
};

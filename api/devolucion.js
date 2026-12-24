// Recibe la solicitud de cambio/devolución del formulario "Mi Cuenta" y la envía por correo
// a la tienda (lacentralmodaa@gmail.com) y una copia al cliente.
const U = require('./_utils');

const MOTIVOS = {
  cambio_talla: 'Cambio de talla',
  defecto: 'Defecto de fabricación',
  no_conforme: 'No cumple expectativas'
};

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

  try {
    const b = (typeof req.body === 'object' && req.body) ? req.body : {};
    const pedidoId = String(b.pedido || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 60);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 120);
    const motivo = MOTIVOS[b.motivo] ? b.motivo : '';
    const detalle = String(b.detalle || '').trim().slice(0, 1500);
    const nombre = String(b.nombre || '').trim().slice(0, 120);

    if (!pedidoId) return res.status(400).json({ error: 'Escribe tu número de pedido.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Escribe un correo electrónico válido.' });
    if (!motivo) return res.status(400).json({ error: 'Selecciona un motivo.' });

    // Buscar el pedido para adjuntar sus datos (si existe y el correo coincide).
    let pedido = null;
    try { pedido = await U.leerPedido(pedidoId); } catch (e) { console.error('Devolución: no se pudo leer el pedido', e.message); }
    const correoCliente = pedido && pedido.cliente ? String(pedido.cliente.email || '').toLowerCase() : '';
    const coincide = !!pedido && correoCliente === email;
    const verificacion = !pedido
      ? '⚠️ Pedido no encontrado en el sistema (puede ser un número mal escrito o un pedido de más de 30 días).'
      : (coincide ? '✅ Pedido encontrado y el correo coincide con el de la compra.' : '⚠️ Pedido encontrado, pero el correo NO coincide con el de la compra.');

    const fecha = U.fechaRD(new Date().toISOString());
    const resumen = `
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <tr><td style="padding:6px 0;color:#777;width:160px">Número de pedido</td><td style="padding:6px 0"><strong>${U.esc(pedidoId)}</strong></td></tr>
        <tr><td style="padding:6px 0;color:#777">Motivo</td><td style="padding:6px 0">${U.esc(MOTIVOS[motivo])}</td></tr>
        <tr><td style="padding:6px 0;color:#777">Detalles</td><td style="padding:6px 0">${U.esc(detalle || '—')}</td></tr>
        <tr><td style="padding:6px 0;color:#777">Fecha de solicitud</td><td style="padding:6px 0">${U.esc(fecha)}</td></tr>
      </table>`;

    const okAdmin = await U.enviarCorreo({
      to: U.correoAdmin(),
      replyTo: email,
      subject: `↩️ Solicitud de devolución · ${pedidoId} · ${MOTIVOS[motivo]}`,
      html: U.marco(`Nueva solicitud de cambio/devolución`, `
        <p style="font-size:14px">${verificacion}</p>
        <p style="font-size:14px"><strong>Cliente:</strong> ${U.esc(nombre || (pedido && pedido.cliente && pedido.cliente.nombre) || '—')} · <a href="mailto:${U.esc(email)}">${U.esc(email)}</a></p>
        ${resumen}
        ${coincide ? `<h3 style="font-size:15px;margin:18px 0 4px">Artículos del pedido</h3>${U.tablaArticulos(pedido)}` : ''}
        <p style="font-size:13px;color:#777;margin-top:16px">Responde a este correo para escribirle directamente al cliente.</p>`)
    });

    if (!okAdmin) {
      return res.status(502).json({ error: 'No pudimos enviar tu solicitud en este momento.' });
    }

    await U.enviarCorreo({
      to: email,
      replyTo: U.correoAdmin(),
      subject: `Recibimos tu solicitud de devolución · Pedido ${pedidoId}`,
      html: U.marco(`Recibimos tu solicitud`, `
        <p style="font-size:14px">Hola${nombre ? ' ' + U.esc(nombre) : ''}, recibimos tu solicitud de cambio o devolución. Nuestro equipo la revisará y te responderá por correo con los siguientes pasos.</p>
        ${resumen}
        <p style="font-size:13px;color:#555;margin-top:16px"><strong>Recuerda:</strong> el artículo debe estar sin usar, con sus etiquetas y empaque original. Plazo: 15 días desde que recibiste tu pedido.</p>
        <p style="font-size:13px;color:#555">Política completa: <a href="${U.esc(U.siteUrl(req))}/#devoluciones">${U.esc(U.siteUrl(req))}/#devoluciones</a></p>`)
    });

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Devolución error:', err.message);
    return res.status(500).json({ error: 'Error interno al enviar la solicitud.' });
  }
};

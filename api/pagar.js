const catalogo = require('./_catalogo');
const U = require('./_utils');

const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const limpiar = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

  try {
    const privateKey = (process.env.AZUL_AUTH_KEY || '').trim();
    if (!privateKey) return res.status(500).json({ error: 'Falta configurar AZUL_AUTH_KEY en las variables de entorno' });

    const produccion = process.env.AZUL_ENV === 'production';
    const merchantId = (process.env.AZUL_MERCHANT_ID || (produccion ? '' : '39038540035')).trim();
    if (!merchantId) return res.status(500).json({ error: 'Falta configurar AZUL_MERCHANT_ID en las variables de entorno' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

    // ---- Cliente ----
    const c = body.customer || {};
    const cliente = {
      nombre: limpiar(c.name, 80),
      email: limpiar(c.email, 120).toLowerCase(),
      direccion: limpiar(c.address, 200),
      provincia: limpiar(c.state, 80)
    };
    if (!cliente.nombre || !cliente.direccion || !cliente.provincia) {
      return res.status(400).json({ error: 'Completa nombre, dirección y provincia.' });
    }
    if (!EMAIL_OK.test(cliente.email)) {
      return res.status(400).json({ error: 'Escribe un correo electrónico válido para recibir la confirmación.' });
    }

    // ---- Artículos: el precio SIEMPRE sale del catálogo del servidor ----
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 30) return res.status(400).json({ error: 'Tu bolsa está vacía.' });

    const articulos = [];
    for (const it of items) {
      const p = catalogo[Number(it.id)];
      const cantidad = parseInt(it.cantidad, 10);
      const talla = limpiar(it.talla, 30);
      if (!p) return res.status(400).json({ error: 'Un artículo de tu bolsa ya no está disponible. Recarga la página.' });
      if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 10) return res.status(400).json({ error: 'Cantidad no válida.' });
      if (!p.tallas.includes(talla)) return res.status(400).json({ error: `Talla no válida para ${p.nombre}.` });
      articulos.push({ id: Number(it.id), nombre: p.nombre, marca: p.marca, talla, cantidad, precioRD: p.precioRD, subtotalRD: p.precioRD * cantidad });
    }
    const totalRD = articulos.reduce((a, x) => a + x.subtotalRD, 0);
    const amountInCents = String(Math.round(totalRD * 100));

    const pedidoId = 'LCM-' + Date.now() + '-' + Math.floor(1000 + Math.random() * 9000);
    const site = U.siteUrl(req);

    // Azul solo acepta regresar al dominio que tiene registrado (GitHub Pages).
    // La página puente azul-retorno.html pasa al cliente, con todos los datos, a /api/resultado en este servidor.
    const retorno = (process.env.AZUL_RETORNO_URL || 'https://lacentral22.github.io/TIENDA-ONLINE/azul-retorno.html').trim();

    const params = {
      MerchantId: merchantId,
      MerchantName: 'La Central Moda',
      MerchantType: 'ecommerce',
      CurrencyCode: '$',
      OrderNumber: pedidoId,
      Amount: amountInCents,
      ITBIS: '000',
      ApprovedUrl: retorno,
      DeclinedUrl: retorno,
      CancelUrl: `${retorno}?cancelado=${pedidoId}`,
      UseCustomField1: '0',
      CustomField1Label: '',
      CustomField1Value: '',
      UseCustomField2: '0',
      CustomField2Label: '',
      CustomField2Value: ''
    };
    const authHash = U.azulHash(Object.values(params).join('') + privateKey, privateKey);

    const pedido = {
      pedido: pedidoId,
      creado: new Date().toISOString(),
      estado: 'pendiente',
      entorno: produccion ? 'produccion' : 'pruebas',
      cliente, articulos, totalRD, amountInCents
    };
    await U.guardarPedido(pedido);

    // Aviso al dueño: pedido iniciado (por si el cliente paga y cierra la ventana antes de volver).
    if (U.correoAdmin()) {
      await U.enviarCorreo({
        to: U.correoAdmin(),
        replyTo: cliente.email,
        subject: `⏳ Pedido iniciado ${pedidoId} · ${U.rd(totalRD)} (pendiente de pago)`,
        html: U.marco(`Pedido iniciado: ${pedidoId}`, `
          <p style="color:#555">El cliente fue enviado a la página de pago de Azul. Recibirás otro correo con el <strong>resultado del pago</strong>.</p>
          <p style="font-size:13px;color:#777">Fecha: ${U.fechaRD(pedido.creado)} · Entorno: ${pedido.entorno}</p>
          <h3 style="font-size:15px;margin:18px 0 4px">Cliente</h3>${U.bloqueCliente(pedido)}
          <h3 style="font-size:15px;margin:18px 0 4px">Artículos</h3>${U.tablaArticulos(pedido)}`)
      });
    }

    const azulUrl = produccion
      ? 'https://pagos.azul.com.do/paymentpage/default.aspx'
      : 'https://pruebas.azul.com.do/PaymentPage/default.aspx';

    return res.status(200).json({
      url: azulUrl,
      pedido: pedidoId,
      params: { ...params, ShowTransactionResult: '0', AuthHash: authHash }
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Error interno: ' + err.message });
  }
};

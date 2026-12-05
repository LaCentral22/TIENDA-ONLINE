// Utilidades compartidas (los archivos que empiezan con "_" no son rutas públicas en Vercel).
const crypto = require('crypto');

const DIAS_GUARDADO = 60 * 60 * 24 * 30; // 30 días

function siteUrl(req) {
  const env = (process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  if (env) return env;
  const protocol = req.headers['x-forwarded-proto'] || 'https';
  return `${protocol}://${req.headers.host}`;
}

// Firma HMAC-SHA512 en UTF-16LE, como exige Azul (solicitud y respuesta).
function azulHash(textoPlano, authKey) {
  return crypto
    .createHmac('sha512', authKey)
    .update(Buffer.from(textoPlano, 'utf16le'))
    .digest('hex');
}

function igualSeguro(a, b) {
  const x = Buffer.from(String(a || '').toLowerCase());
  const y = Buffer.from(String(b || '').toLowerCase());
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

// ---------- Base de datos de pedidos (Upstash Redis / Vercel KV) ----------
function buscarVar(sufijos) {
  for (const suf of sufijos) {
    if (process.env[suf]) return process.env[suf];
  }
  // Acepta también nombres con prefijo (por ejemplo STORAGE_KV_REST_API_URL)
  for (const nombre of Object.keys(process.env)) {
    for (const suf of sufijos) {
      if (nombre.endsWith('_' + suf) && process.env[nombre]) return process.env[nombre];
    }
  }
  return '';
}

function kvConfig() {
  const url = buscarVar(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL']);
  const token = buscarVar(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']);
  if (!url || !token) {
    // Solo nombres (nunca valores) para saber qué conectó Vercel
    const vistas = Object.keys(process.env).filter(n => /KV|REDIS|UPSTASH/i.test(n));
    throw new Error('Falta conectar la base de datos de pedidos (Upstash Redis) en Vercel. Variables encontradas: ' + (vistas.length ? vistas.join(', ') : 'ninguna'));
  }
  return { url: url.replace(/\/+$/, ''), token };
}

async function kv(comando) {
  const { url, token } = kvConfig();
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(comando)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw new Error('Base de datos: ' + (data.error || r.status));
  return data.result;
}

async function guardarPedido(pedido) {
  await kv(['SET', `lcm:pedido:${pedido.pedido}`, JSON.stringify(pedido), 'EX', DIAS_GUARDADO]);
}

async function leerPedido(id) {
  const raw = await kv(['GET', `lcm:pedido:${id}`]);
  return raw ? JSON.parse(raw) : null;
}

// Devuelve true solo la primera vez para cada pedido (evita correos duplicados si recargan la página).
async function marcarProcesado(id) {
  const r = await kv(['SET', `lcm:procesado:${id}`, '1', 'NX', 'EX', DIAS_GUARDADO]);
  return r === 'OK';
}

// ---------- Correo (Resend) ----------
async function enviarCorreo({ to, subject, html, replyTo }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) {
    console.error('Correo no enviado: faltan RESEND_API_KEY o EMAIL_FROM');
    return false;
  }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, html, ...(replyTo ? { reply_to: replyTo } : {}) })
    });
    if (!r.ok) {
      console.error('Resend error', r.status, await r.text());
      return false;
    }
    return true;
  } catch (e) {
    console.error('Resend fallo', e);
    return false;
  }
}

function correoAdmin() {
  return (process.env.EMAIL_ADMIN || 'lacentralmodaa@gmail.com').trim();
}

// ---------- Plantillas ----------
const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const rd = n => 'RD$ ' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fechaRD(iso) {
  try {
    return new Date(iso).toLocaleString('es-DO', { timeZone: 'America/Santo_Domingo', dateStyle: 'long', timeStyle: 'short' });
  } catch (e) { return iso; }
}

function marco(titulo, cuerpo) {
  return `<!DOCTYPE html><html><body style="margin:0;background:#f4f1ea;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
  <div style="max-width:620px;margin:0 auto;padding:24px 12px">
    <div style="background:#0a0a0c;padding:22px;text-align:center;border-radius:12px 12px 0 0">
      <div style="font-family:Georgia,serif;letter-spacing:4px;color:#D4AF37;font-size:20px;font-weight:bold">LA CENTRAL MODA</div>
    </div>
    <div style="background:#ffffff;padding:26px 24px;border-radius:0 0 12px 12px">
      <h2 style="margin:0 0 16px;font-size:20px">${titulo}</h2>
      ${cuerpo}
    </div>
    <p style="text-align:center;font-size:11px;color:#888;margin-top:14px">La Central Moda · Pagos procesados por Azul en RD$</p>
  </div></body></html>`;
}

function tablaArticulos(p) {
  const filas = p.articulos.map(a => `
    <tr>
      <td style="padding:8px 6px;border-bottom:1px solid #eee"><strong>${esc(a.nombre)}</strong><br><span style="color:#777;font-size:12px">${esc(a.marca)} · Talla: ${esc(a.talla)} · Ref. #${a.id}</span></td>
      <td style="padding:8px 6px;border-bottom:1px solid #eee;text-align:center">${a.cantidad}</td>
      <td style="padding:8px 6px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">${rd(a.subtotalRD)}</td>
    </tr>`).join('');
  return `<table style="width:100%;border-collapse:collapse;font-size:14px;margin:8px 0 4px">
    <tr style="background:#f7f3e8"><th style="padding:8px 6px;text-align:left">Artículo</th><th style="padding:8px 6px">Cant.</th><th style="padding:8px 6px;text-align:right">Subtotal</th></tr>
    ${filas}
    <tr><td style="padding:8px 6px">Envío</td><td></td><td style="padding:8px 6px;text-align:right">GRATIS</td></tr>
    <tr><td style="padding:10px 6px;font-size:16px"><strong>Total</strong></td><td></td><td style="padding:10px 6px;text-align:right;font-size:16px;color:#9a7b1c"><strong>${rd(p.totalRD)}</strong></td></tr>
  </table>`;
}

function bloqueCliente(p) {
  const c = p.cliente;
  return `<table style="width:100%;font-size:14px;line-height:1.6">
    <tr><td style="color:#777;width:140px">Nombre</td><td>${esc(c.nombre)}</td></tr>
    <tr><td style="color:#777">Correo</td><td>${esc(c.email)}</td></tr>
    <tr><td style="color:#777">Teléfono</td><td>${esc(c.telefono)}</td></tr>
    <tr><td style="color:#777">Dirección</td><td>${esc(c.direccion)}</td></tr>
    <tr><td style="color:#777">Provincia / Ciudad</td><td>${esc(c.provincia)}</td></tr>
  </table>`;
}

function bloquePago(r) {
  const fila = (k, v) => v ? `<tr><td style="color:#777;width:170px">${k}</td><td>${esc(v)}</td></tr>` : '';
  return `<table style="width:100%;font-size:14px;line-height:1.6">
    ${fila('Resultado', r.estadoTexto)}
    ${fila('Mensaje de Azul', r.ResponseMessage)}
    ${fila('Detalle del error', r.ErrorDescription)}
    ${fila('Código de autorización', r.AuthorizationCode)}
    ${fila('Código ISO', r.IsoCode)}
    ${fila('Referencia (RRN)', r.RRN)}
    ${fila('Orden Azul', r.AzulOrderId)}
    ${fila('Fecha Azul', r.DateTime)}
    ${fila('Monto cobrado', r.Amount ? rd(Number(r.Amount) / 100) : '')}
    ${fila('Firma de Azul', r.firmaValida ? 'Verificada ✔' : 'NO válida ✘')}
    ${fila('Monto coincide', r.montoCoincide ? 'Sí ✔' : 'NO ✘')}
  </table>`;
}

module.exports = {
  siteUrl, azulHash, igualSeguro,
  guardarPedido, leerPedido, marcarProcesado,
  enviarCorreo, correoAdmin,
  esc, rd, fechaRD, marco, tablaArticulos, bloqueCliente, bloquePago
};

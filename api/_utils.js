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

// ---------- Base de datos de pedidos (Redis) ----------
// Funciona con la conexión REST de Upstash (KV_REST_API_URL / KV_REST_API_TOKEN)
// o con una URL normal de Redis (redis:// o rediss://), como MY_CENTRAL22_REDIS_URL.
const net = require('net');
const tls = require('tls');

function buscarVar(sufijos) {
  for (const suf of sufijos) {
    if (process.env[suf]) return process.env[suf];
  }
  // Acepta también nombres con prefijo (por ejemplo MY_CENTRAL22_REDIS_URL)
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
  if (url && token) return { tipo: 'rest', url: url.replace(/\/+$/, ''), token };
  const redisUrl = buscarVar(['REDIS_URL', 'KV_URL']);
  if (redisUrl && /^rediss?:\/\//i.test(redisUrl)) return { tipo: 'tcp', url: redisUrl };
  // Solo nombres (nunca valores) para saber qué conectó Vercel
  const vistas = Object.keys(process.env).filter(n => /KV|REDIS|UPSTASH/i.test(n));
  throw new Error('Falta conectar la base de datos de pedidos (Redis) en Vercel. Variables encontradas: ' + (vistas.length ? vistas.join(', ') : 'ninguna'));
}

// Cliente mínimo de Redis (protocolo RESP) sin dependencias externas.
function codificar(args) {
  let out = `*${args.length}\r\n`;
  for (const a of args) {
    const b = Buffer.from(String(a), 'utf8');
    out += `$${b.length}\r\n` + b.toString('utf8') + '\r\n';
  }
  return out;
}

// Lee una respuesta RESP desde buf en la posición pos. Devuelve { valor, pos } o null si falta data.
function leerRespuesta(buf, pos) {
  if (pos >= buf.length) return null;
  const fin = buf.indexOf('\r\n', pos);
  if (fin === -1) return null;
  const tipo = String.fromCharCode(buf[pos]);
  const linea = buf.toString('utf8', pos + 1, fin);
  const sig = fin + 2;
  if (tipo === '+') return { valor: linea, pos: sig };
  if (tipo === '-') return { valor: new Error(linea), pos: sig };
  if (tipo === ':') return { valor: Number(linea), pos: sig };
  if (tipo === '$') {
    const n = parseInt(linea, 10);
    if (n === -1) return { valor: null, pos: sig };
    if (buf.length < sig + n + 2) return null;
    return { valor: buf.toString('utf8', sig, sig + n), pos: sig + n + 2 };
  }
  if (tipo === '*') {
    const n = parseInt(linea, 10);
    if (n === -1) return { valor: null, pos: sig };
    const arr = [];
    let p = sig;
    for (let i = 0; i < n; i++) {
      const r = leerRespuesta(buf, p);
      if (!r) return null;
      arr.push(r.valor);
      p = r.pos;
    }
    return { valor: arr, pos: p };
  }
  throw new Error('Respuesta de Redis no reconocida');
}

function redisTcp(redisUrl, comando) {
  return new Promise((resolve, reject) => {
    const u = new URL(redisUrl);
    const seguro = u.protocol === 'rediss:';
    const puerto = Number(u.port) || 6379;
    const usuario = decodeURIComponent(u.username || '');
    const clave = decodeURIComponent(u.password || '');
    const db = (u.pathname || '').replace('/', '');

    const comandos = [];
    if (clave) comandos.push(usuario ? ['AUTH', usuario, clave] : ['AUTH', clave]);
    if (db && db !== '0') comandos.push(['SELECT', db]);
    comandos.push(comando);

    const opciones = { host: u.hostname, port: puerto };
    const socket = seguro ? tls.connect({ ...opciones, servername: u.hostname }) : net.connect(opciones);
    let buf = Buffer.alloc(0);
    const respuestas = [];
    let pos = 0;
    let terminado = false;
    const acabar = (err, val) => {
      if (terminado) return;
      terminado = true;
      clearTimeout(timer);
      socket.destroy();
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => acabar(new Error('Base de datos: tiempo de espera agotado')), 8000);

    socket.on(seguro ? 'secureConnect' : 'connect', () => {
      socket.write(comandos.map(codificar).join(''));
    });
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      try {
        let r;
        while (respuestas.length < comandos.length && (r = leerRespuesta(buf, pos))) {
          respuestas.push(r.valor);
          pos = r.pos;
        }
      } catch (e) { return acabar(e); }
      if (respuestas.length === comandos.length) {
        const error = respuestas.find(v => v instanceof Error);
        if (error) return acabar(new Error('Base de datos: ' + error.message));
        acabar(null, respuestas[respuestas.length - 1]);
      }
    });
    socket.on('error', e => acabar(new Error('Base de datos: ' + e.message)));
    socket.on('close', () => acabar(new Error('Base de datos: conexión cerrada')));
  });
}

async function kv(comando) {
  const cfg = kvConfig();
  if (cfg.tipo === 'tcp') return redisTcp(cfg.url, comando);
  const r = await fetch(cfg.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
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

// ---------- Correo ----------
// Principal: Resend (RESEND_API_KEY). Remitente: EMAIL_FROM o tiendadigital@lacentralmoda.online.
// Respaldo: Gmail por SMTP (GMAIL_APP_PASSWORD), solo si Resend no está configurado.

const b64 = s => Buffer.from(String(s), 'utf8').toString('base64');
const cabecera = s => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;
const limpiarDir = s => String(s || '').replace(/[\r\n<>]/g, '').trim();

function smtpEnviar({ user, pass, fromName, to, subject, html, replyTo }) {
  return new Promise((resolve, reject) => {
    const host = process.env.SMTP_HOST || 'smtp.gmail.com';
    const port = Number(process.env.SMTP_PORT || 465);
    const sock = tls.connect({ host, port, servername: host });
    let buf = '';
    let espera = null;
    const cola = [];
    const temporizador = setTimeout(() => { sock.destroy(); reject(new Error('SMTP: tiempo de espera agotado')); }, 15000);

    sock.setEncoding('utf8');
    sock.on('data', d => {
      buf += d;
      // Separa respuestas completas: termina en una línea "NNN texto" (no "NNN-")
      let lineas = buf.split('\r\n');
      let inicio = 0;
      for (let i = 0; i < lineas.length - 1; i++) {
        if (/^\d{3}(?: |$)/.test(lineas[i])) {
          cola.push(lineas.slice(inicio, i + 1).join('\n'));
          inicio = i + 1;
        }
      }
      buf = lineas.slice(inicio).join('\r\n');
      while (espera && cola.length) { const e = espera; espera = null; e(cola.shift()); }
    });
    sock.on('error', e => { clearTimeout(temporizador); reject(e); });
    sock.on('close', () => { clearTimeout(temporizador); reject(new Error('SMTP: Gmail cerró la conexión')); });

    const leer = () => new Promise(r => { if (cola.length) r(cola.shift()); else espera = r; });
    const paso = async (cmd, codigo, ocultar) => {
      if (cmd !== null) sock.write(cmd + '\r\n');
      const resp = await leer();
      if (!resp.startsWith(String(codigo))) {
        throw new Error(`SMTP ${ocultar ? '(credenciales)' : (cmd || 'saludo')} -> ${resp}`);
      }
      return resp;
    };

    (async () => {
      await paso(null, 220);
      await paso('EHLO lacentralmoda', 250);
      await paso('AUTH LOGIN', 334);
      await paso(b64(user), 334, true);
      await paso(b64(pass), 235, true);
      await paso(`MAIL FROM:<${user}>`, 250);
      await paso(`RCPT TO:<${to}>`, 250);
      await paso('DATA', 354);
      const mensaje = [
        `From: ${cabecera(fromName)} <${user}>`,
        `To: <${to}>`,
        ...(replyTo ? [`Reply-To: <${replyTo}>`] : []),
        `Subject: ${cabecera(subject)}`,
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${user.split('@')[1] || 'gmail.com'}>`,
        'MIME-Version: 1.0',
        'Content-Type: text/html; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        b64(html).replace(/.{1,76}/g, '$&\r\n').trimEnd(),
        '.'
      ].join('\r\n');
      await paso(mensaje, 250);
      sock.write('QUIT\r\n');
      sock.end();
      clearTimeout(temporizador);
      resolve(true);
    })().catch(e => { clearTimeout(temporizador); sock.destroy(); reject(e); });
  });
}

async function enviarGmail({ to, subject, html, replyTo }) {
  const user = limpiarDir(process.env.GMAIL_USER || 'lacentralmodaa@gmail.com');
  const pass = String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  try {
    await smtpEnviar({
      user, pass,
      fromName: process.env.EMAIL_NOMBRE || 'La Central Moda',
      to, subject, html, replyTo
    });
    console.log('Correo enviado (Gmail) a', to);
    return true;
  } catch (e) {
    console.error('Gmail fallo:', e.message);
    return false;
  }
}

async function enviarResend({ to, subject, html, replyTo }) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  let from = String(process.env.EMAIL_FROM || 'tiendadigital@lacentralmoda.online').trim();
  // Si EMAIL_FROM es solo la dirección, se añade el nombre de la tienda
  if (from && !from.includes('<')) from = `${process.env.EMAIL_NOMBRE || 'La Central Moda'} <${from}>`;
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
    console.log('Correo enviado (Resend) a', to);
    return true;
  } catch (e) {
    console.error('Resend fallo:', e.message);
    return false;
  }
}

async function enviarCorreo({ to, subject, html, replyTo }) {
  const destino = limpiarDir(to);
  const responder = replyTo ? limpiarDir(replyTo) : undefined;
  if (!destino) {
    console.error('Correo no enviado: destinatario vacío');
    return false;
  }
  const datos = { to: destino, subject, html, replyTo: responder };
  if (process.env.RESEND_API_KEY) return enviarResend(datos);
  if (process.env.GMAIL_APP_PASSWORD) return enviarGmail(datos);
  console.error('Correo no enviado: falta RESEND_API_KEY en las variables de Vercel');
  return false;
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
    <p style="text-align:center;font-size:11px;color:#888;margin-top:14px;line-height:1.6">LA CENTRAL MODA · <a href="https://www.lacentralmoda.online" style="color:#9a7b1c">www.lacentralmoda.online</a> · Santo Domingo, Distrito Nacional, República Dominicana<br>
    Atención al cliente: lacentralmodaa@gmail.com · Pagos procesados por Azul en RD$<br>
    <a href="https://www.lacentralmoda.online/#devoluciones" style="color:#9a7b1c">Cambios y Devoluciones</a> · <a href="https://www.lacentralmoda.online/#cancelaciones" style="color:#9a7b1c">Cancelaciones</a> · <a href="https://www.lacentralmoda.online/#terminos" style="color:#9a7b1c">Términos y Condiciones</a></p>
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

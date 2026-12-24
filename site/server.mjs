// Front door for the product: serves the public landing page to visitors,
// handles sign-in, and passes signed-in requests through to the app.
// No dependencies: Node 20+ only.
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { createHash, createHmac, scryptSync, timingSafeEqual, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const PORT = Number(env.SITE_PORT || 5100);
const HOST = env.SITE_HOST || '0.0.0.0';
const UPSTREAM = env.SITE_UPSTREAM ? new URL(env.SITE_UPSTREAM) : null;
const STATIC_DIR = env.SITE_STATIC_DIR || null;
// When the app has its own sign-in elsewhere, /login just sends people there.
const SIGNIN_URL = env.SITE_SIGNIN_URL || null;
const SECRET = env.SITE_SECRET || randomBytes(32).toString('hex');
const SESSION_HOURS = Number(env.SITE_SESSION_HOURS || 12);
const COOKIE = 'site_session';
// One-click demo: /demo signs visitors in as this account, server-side, so no
// password ever reaches the browser. Only works when the account is in SITE_USERS.
const DEMO_USER = env.SITE_DEMO_USER || 'demo';
const PUBLIC_DIR = join(here, 'public');

// SITE_USERS = "name:salt:hash,name2:salt:hash" (scrypt, 64-byte key, hex)
const users = new Map(
  (env.SITE_USERS || '')
    .split(',')
    .map((entry) => entry.trim().split(':'))
    .filter((parts) => parts.length === 3)
    .map(([name, salt, hash]) => [name, { salt, hash }]),
);

if (!UPSTREAM && !STATIC_DIR && !SIGNIN_URL) {
  console.error('Set SITE_UPSTREAM, SITE_STATIC_DIR or SITE_SIGNIN_URL');
  process.exit(1);
}
if (users.size === 0 && !SIGNIN_URL) console.warn('No SITE_USERS set: nobody can sign in');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
  '.py': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.whl': 'application/zip',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
};

// ---- sessions -------------------------------------------------------------

const sign = (value) => createHmac('sha256', SECRET).update(value).digest('base64url');

function makeSession(name) {
  const payload = Buffer.from(`${name}|${Date.now() + SESSION_HOURS * 3600e3}`).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readSession(req) {
  const raw = parseCookies(req.headers.cookie)[COOKIE];
  if (!raw) return null;
  const [payload, mac] = raw.split('.');
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const [name, exp] = Buffer.from(payload, 'base64url').toString().split('|');
  if (!users.has(name) || Number(exp) < Date.now()) return null;
  return { name };
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function stripOurCookie(header) {
  if (!header) return header;
  const rest = header
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith(`${COOKIE}=`));
  return rest.length ? rest.join('; ') : undefined;
}

const isSecure = (req) => req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);

function sessionCookie(req, value, maxAge) {
  return [
    `${COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    isSecure(req) ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

function checkPassword(name, password) {
  const user = users.get(name);
  // Hash anyway so a wrong name costs the same time as a wrong password.
  const salt = user ? user.salt : '00';
  const actual = scryptSync(String(password), salt, 64);
  if (!user) return false;
  const expected = Buffer.from(user.hash, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// ---- sign-in attempt limit (per address, 10 per 15 minutes) ---------------

const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60e3);
  attempts.set(ip, recent);
  return recent.length >= 10;
}
const noteFailure = (ip) => attempts.get(ip)?.push(Date.now());

// One-click demo sign-ins: per address, 20 per 15 minutes.
const demoHits = new Map();
function tooManyDemos(ip) {
  const now = Date.now();
  const recent = (demoHits.get(ip) || []).filter((t) => now - t < 15 * 60e3);
  if (recent.length >= 20) {
    demoHits.set(ip, recent);
    return true;
  }
  recent.push(now);
  demoHits.set(ip, recent);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const map of [attempts, demoHits]) {
    for (const [ip, list] of map) if (!list.some((t) => now - t < 15 * 60e3)) map.delete(ip);
  }
}, 15 * 60e3).unref();
const clientIp = (req) =>
  String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0]
    .trim();

// ---- helpers --------------------------------------------------------------

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

const redirect = (res, location, headers = {}) => send(res, 303, '', { location, ...headers });

function safeNext(value) {
  const next = String(value || '/');
  return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
}

async function serveFile(res, root, urlPath, { cache = 'no-cache', fallback } = {}) {
  const clean = normalize(decodeURIComponent(urlPath.split('?')[0])).replace(/^([/\\])+/, '');
  let file = join(root, clean);
  if (!file.startsWith(root)) return false;
  try {
    let info = await stat(file);
    if (info.isDirectory()) {
      file = join(file, 'index.html');
      info = await stat(file);
    }
    const body = await readFile(file);
    send(res, 200, body, {
      'content-type': TYPES[extname(file)] || 'application/octet-stream',
      'cache-control': cache,
    });
    return true;
  } catch {
    if (fallback) return serveFile(res, root, fallback, { cache });
    return false;
  }
}

async function readBody(req, limit = 8192) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

let loginTemplate = '';
async function loginPage(message = '', next = '/') {
  if (!loginTemplate) loginTemplate = await readFile(join(PUBLIC_DIR, 'login.html'), 'utf8');
  const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return loginTemplate
    .replace('{{message}}', message ? `<p class="login-error" role="alert">${escape(message)}</p>` : '')
    .replaceAll('{{next-url}}', encodeURIComponent(next))
    .replaceAll('{{next}}', escape(next))
    .replace('{{hint}}', env.SITE_DEMO_HINT ? `<p class="login-hint">${escape(env.SITE_DEMO_HINT)}</p>` : '');
}

// Added to every app page once signed in: the install manifest and a small
// account tab. Collapsed it is a 14px tab on the left edge, inside the page
// gutter; a tap, hover or keyboard focus slides out "Demo session · Sign out".
// The chip's files carry a content version so caches pick up changes at once.
const APP_HEAD = () => `<link rel="manifest" href="/manifest.webmanifest"><link rel="stylesheet" href="/site/account.css?v=${ACCOUNT_VERSION}">`;
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const APP_BODY = (name) => {
  const label = name === DEMO_USER ? 'Demo session' : `Signed in as ${escapeHtml(name)}`;
  return (
    `<div class="site-account" data-site-account>` +
    `<button type="button" class="site-account-chip" aria-expanded="false" aria-controls="site-account-panel" aria-label="${label}: account menu">` +
    `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="8.5" r="3.6" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M5 19.5c1.2-3.3 3.8-5 7-5s5.8 1.7 7 5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>` +
    `</button>` +
    `<form id="site-account-panel" class="site-account-panel" method="post" action="/logout">` +
    `<span class="site-account-name">${label}</span><span class="site-account-sep" aria-hidden="true">·</span>` +
    `<button type="submit" class="site-account-out">Sign out</button></form></div>` +
    `<script src="/site/account.js?v=${ACCOUNT_VERSION}" defer></script><script src="/site/register-sw.js" defer></script>`
  );
};
// Opens and closes the tab on tap (touch browsers do not focus buttons on tap).
const ACCOUNT_JS = `(function () {
  var box = document.querySelector('[data-site-account]');
  if (!box) return;
  var chip = box.querySelector('.site-account-chip');
  var set = function (open) { box.classList.toggle('is-open', open); chip.setAttribute('aria-expanded', String(open)); };
  chip.addEventListener('click', function (e) { e.stopPropagation(); set(!box.classList.contains('is-open')); });
  document.addEventListener('click', function (e) { if (!box.contains(e.target)) set(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && box.classList.contains('is-open')) { set(false); chip.focus(); } });
  // If the app is wider than the phone, the layout viewport grows past the
  // screen and a fixed tab would sit below it; keep it on the visible part.
  var vv = window.visualViewport;
  if (!vv) return;
  var place = function () {
    box.style.transform = '';
    if (vv.scale > 1.01) return;
    var r = box.getBoundingClientRect();
    var gap = parseFloat(getComputedStyle(box).bottom) || 0;
    var dy = vv.offsetTop + vv.height - gap - r.bottom;
    var dx = vv.offsetLeft;
    if (Math.abs(dy) > 1 || dx > 1) box.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
  };
  vv.addEventListener('resize', place);
  vv.addEventListener('scroll', place);
  addEventListener('resize', place);
  addEventListener('scroll', place, { passive: true });
  addEventListener('load', place);
  [0, 800, 2500].forEach(function (ms) { setTimeout(place, ms); });
})();
`;
const ACCOUNT_VERSION = createHash('sha256')
  .update(ACCOUNT_JS)
  .update(await readFile(join(PUBLIC_DIR, 'account.css')).catch(() => ''))
  .digest('hex')
  .slice(0, 10);

// ---- proxy ----------------------------------------------------------------

function forwardHeaders(req) {
  const headers = { ...req.headers };
  const cookie = stripOurCookie(headers.cookie);
  if (cookie) headers.cookie = cookie;
  else delete headers.cookie;
  headers['x-forwarded-for'] = clientIp(req);
  headers['x-forwarded-proto'] = headers['x-forwarded-proto'] || (isSecure(req) ? 'https' : 'http');
  headers['x-forwarded-host'] = headers['x-forwarded-host'] || headers.host || '';
  headers['accept-encoding'] = 'identity';
  return headers;
}

function proxy(req, res, session) {
  const upstream = httpRequest(
    {
      host: UPSTREAM.hostname,
      port: UPSTREAM.port || 80,
      method: req.method,
      path: req.url,
      headers: forwardHeaders(req),
    },
    (up) => {
      const type = String(up.headers['content-type'] || '');
      if (!type.includes('text/html') || up.headers['content-encoding']) {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
        return;
      }
      const chunks = [];
      up.on('data', (c) => chunks.push(c));
      up.on('end', () => {
        const html = Buffer.concat(chunks)
          .toString()
          .replace(/<\/head>/i, `${APP_HEAD()}</head>`)
          .replace(/<\/body>(?![\s\S]*<\/body>)/i, `${APP_BODY(session.name)}</body>`);
        const headers = { ...up.headers };
        delete headers['content-length'];
        res.writeHead(up.statusCode || 200, headers);
        res.end(html);
      });
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) send(res, 502, 'The app is not answering right now.', { 'content-type': 'text/plain' });
    else res.end();
  });
  req.pipe(upstream);
}

// ---- routes ---------------------------------------------------------------

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const path = url.pathname;
  const session = readSession(req);

  if (path === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });

  // Public files: landing styles, icons, manifest, service worker, offline page.
  if (path === '/site/account.js') {
    return send(res, 200, ACCOUNT_JS, { 'content-type': TYPES['.js'], 'cache-control': 'public, max-age=3600' });
  }
  if (path.startsWith('/site/')) {
    if (await serveFile(res, PUBLIC_DIR, path.slice(6), { cache: 'public, max-age=3600' })) return;
    return send(res, 404, 'Not found');
  }
  if (path === '/manifest.webmanifest' || path === '/sw.js' || path === '/offline.html') {
    if (await serveFile(res, PUBLIC_DIR, path)) return;
  }

  if (SIGNIN_URL && path === '/login') return redirect(res, SIGNIN_URL);

  if (path === '/login') {
    const next = safeNext(url.searchParams.get('next'));
    if (req.method === 'GET') {
      if (session) return redirect(res, next);
      return send(res, 200, await loginPage('', next), { 'content-type': TYPES['.html'], 'cache-control': 'no-store' });
    }
    if (req.method === 'POST') {
      const ip = clientIp(req);
      if (tooManyAttempts(ip)) {
        return send(res, 429, await loginPage('Too many attempts. Try again in 15 minutes.', next), {
          'content-type': TYPES['.html'],
        });
      }
      let form;
      try {
        form = new URLSearchParams(await readBody(req));
      } catch {
        return send(res, 413, 'Too large');
      }
      const name = String(form.get('username') || '').trim();
      const target = safeNext(form.get('next'));
      if (name && checkPassword(name, form.get('password') || '')) {
        return redirect(res, target, { 'set-cookie': sessionCookie(req, makeSession(name), SESSION_HOURS * 3600) });
      }
      noteFailure(ip);
      return send(res, 401, await loginPage('That username and password don’t match.', target), {
        'content-type': TYPES['.html'],
        'cache-control': 'no-store',
      });
    }
    return send(res, 405, 'Method not allowed', { allow: 'GET, POST' });
  }

  // One click into the live demo, no typing. GET so any link works; it only
  // ever signs in as the demo account, so a forged link cannot do more than that.
  if (path === '/demo') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', { allow: 'GET' });
    const next = safeNext(url.searchParams.get('next'));
    if (session) return redirect(res, next, { 'cache-control': 'no-store' });
    if (!users.has(DEMO_USER)) return redirect(res, `/login?next=${encodeURIComponent(next)}`);
    if (tooManyDemos(clientIp(req))) {
      return send(res, 429, await loginPage('Too many demo sign-ins from your network. Try again in 15 minutes.', next), {
        'content-type': TYPES['.html'],
        'cache-control': 'no-store',
        'retry-after': '900',
      });
    }
    return redirect(res, next, {
      'set-cookie': sessionCookie(req, makeSession(DEMO_USER), SESSION_HOURS * 3600),
      'cache-control': 'no-store',
    });
  }

  if (path === '/logout') {
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { allow: 'POST' });
    return redirect(res, '/', { 'set-cookie': sessionCookie(req, '', 0) });
  }

  if (!session) {
    if (path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (await serveFile(res, PUBLIC_DIR, 'landing.html')) return;
    }
    const wantsPage = String(req.headers.accept || '').includes('text/html');
    if (wantsPage) return redirect(res, `/login?next=${encodeURIComponent(req.url)}`);
    return send(res, 401, JSON.stringify({ error: 'Sign in first' }), { 'content-type': 'application/json' });
  }

  if (UPSTREAM) return proxy(req, res, session);
  if (!STATIC_DIR) return send(res, 404, 'Not found');

  // Static app: inject the same head and body additions into its HTML.
  const clean = path.endsWith('/') ? `${path}index.html` : path;
  if (extname(clean) === '.html' || !extname(clean)) {
    const file = join(STATIC_DIR, normalize(decodeURIComponent(extname(clean) ? clean : `${clean}/index.html`)));
    if (file.startsWith(STATIC_DIR)) {
      try {
        const html = (await readFile(file, 'utf8'))
          .replace(/<\/head>/i, `${APP_HEAD()}</head>`)
          .replace(/<\/body>(?![\s\S]*<\/body>)/i, `${APP_BODY(session.name)}</body>`);
        return send(res, 200, html, { 'content-type': TYPES['.html'], 'cache-control': 'no-cache' });
      } catch {
        /* fall through to plain file serving */
      }
    }
  }
  if (await serveFile(res, STATIC_DIR, path)) return;
  return send(res, 404, 'Not found');
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(error);
    if (!res.headersSent) send(res, 500, 'Something went wrong.');
    else res.end();
  });
});

// WebSockets pass through for signed-in users only.
server.on('upgrade', (req, socket, head) => {
  if (!UPSTREAM || !readSession(req)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  const up = connect(Number(UPSTREAM.port || 80), UPSTREAM.hostname, () => {
    const headers = forwardHeaders(req);
    delete headers['accept-encoding'];
    const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) up.write(head);
    up.pipe(socket).pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

server.listen(PORT, HOST, () => console.log(`front door on ${HOST}:${PORT}`));

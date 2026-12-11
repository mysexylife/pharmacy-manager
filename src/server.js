import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { userFromToken } from './auth.js';
import { buildRoutes, HttpError } from './api.js';
import { dailyBackup } from './backup.js';

const PUBLIC_DIR = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const MAX_BODY = 1024 * 1024;

function compile(routes) {
  return routes.map((r) => ({
    ...r,
    regex: new RegExp(`^${r.path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`),
  }));
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

async function readJson(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, '요청이 너무 큽니다');
    chunks.push(c);
  }
  if (!size) return {};
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'JSON만 받을 수 있습니다');
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON 형식이 올바르지 않습니다');
  }
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(JSON.stringify(body));
}

// backupDir: 서버 안 자동 백업을 둘 폴더(없으면 자동 백업을 하지 않는다)
// backupToken: 외부 자동 백업(GitHub Actions)이 /api/backup/export 를 받아 갈 때 쓰는 비밀값 (32자 이상. 없으면 그 주소는 닫혀 있다)
export function createApp(db, { secureCookie = false, trustProxy = false, backupDir = null, backupToken = null } = {}) {
  const ctx = { backupDir };
  const externalToken = backupToken && backupToken.length >= 32 ? backupToken : null;
  if (backupToken && !externalToken) console.warn('BACKUP_TOKEN이 너무 짧아(32자 미만) 외부 백업 주소를 열지 않습니다.');
  ctx.backupExternal = Boolean(externalToken);
  const routes = compile(buildRoutes(db, ctx));
  const attempts = new Map(); // 로그인 시도 제한: 같은 곳에서 같은 아이디로 10분에 8회

  function rateLimit(key) {
    const now = Date.now();
    const recent = (attempts.get(key) ?? []).filter((t) => now - t < 10 * 60 * 1000);
    if (recent.length >= 8) throw new HttpError(429, '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요');
    recent.push(now);
    attempts.set(key, recent);
  }

  // 호스팅 서비스 뒤에서는 접속자 주소가 X-Forwarded-For에 들어 있다.
  const clientIp = (req) => (trustProxy && req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
    : req.socket.remoteAddress);

  const sessionCookie = (s) =>
    `sid=${s.token}; HttpOnly; SameSite=Strict; Path=/${s.remember ? `; Max-Age=${s.maxAge}` : ''}${secureCookie ? '; Secure' : ''}`;
  const clearCookie = `sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie ? '; Secure' : ''}`;

  async function handleApi(req, res, url) {
    const route = routes.find((r) => r.method === req.method && r.regex.test(url.pathname));
    if (!route) throw new HttpError(404, '찾을 수 없습니다');
    const ip = clientIp(req);
    const token = parseCookies(req.headers.cookie).sid;
    let user = null;
    if (route.access === 'token') {
      // 로그인 대신 서버 비밀값(BACKUP_TOKEN)으로 여는 주소. 비밀값이 없으면 아예 없는 주소처럼 닫아 둔다.
      if (!externalToken) throw new HttpError(404, '찾을 수 없습니다');
      const given = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const same = timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(externalToken).digest());
      if (!same) {
        rateLimit('backup-token'); // 틀린 시도는 같은 곳에서 10분에 8회까지만
        throw new HttpError(401, '인증이 필요합니다');
      }
    } else {
      user = userFromToken(db, token);
      if (route.access !== 'public' && !user) throw new HttpError(401, '로그인이 필요합니다');
    }

    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req, route.bodyLimit) : {};
    const result = route.handler({
      user, token, body,
      params: url.pathname.match(route.regex).groups ?? {},
      query: url.searchParams,
      rateLimit: (name) => rateLimit(`${ip}|${name}`),
    });
    const headers = {};
    if (result.session) headers['Set-Cookie'] = sessionCookie(result.session);
    if (result.clearSession) headers['Set-Cookie'] = clearCookie;
    if (result.raw) {
      res.writeHead(200, {
        'Content-Type': result.contentType,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      });
      res.end(result.raw);
      return;
    }
    sendJson(res, result.status ?? 200, result.body, headers);
  }

  async function serveStatic(res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = join(PUBLIC_DIR, normalize(rel));
    if (!file.startsWith(PUBLIC_DIR)) throw new HttpError(404, '찾을 수 없습니다');
    try {
      const data = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
        // 글꼴은 바뀌지 않으므로 오래 보관하고, 나머지는 매번 새로 확인한다.
        'Cache-Control': pathname.startsWith('/fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        ...SECURITY_HEADERS,
      });
      res.end(data);
    } catch {
      throw new HttpError(404, '찾을 수 없습니다');
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else if (req.method === 'GET') await serveStatic(res, url.pathname);
      else throw new HttpError(404, '찾을 수 없습니다');
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      sendJson(res, e.status ?? 500, { error: e instanceof HttpError ? e.message : '서버 오류가 발생했습니다' });
    }
  });

  // 휴지통은 30일이 지나면 비운다 (시작할 때 한 번, 그 뒤 하루에 한 번).
  ctx.purgeTrash();
  const timer = setInterval(() => ctx.purgeTrash(), 24 * 3600 * 1000);
  timer.unref();
  server.on('close', () => clearInterval(timer));

  // 서버 안 자동 백업: 시작할 때 한 번, 그 뒤 한 시간마다 "오늘 백업이 있는지" 확인해 없으면 만든다.
  // (잠들어 있던 서버가 깨어나면 곧바로 오늘 치를 만든다)
  if (backupDir) {
    const runBackup = () => {
      try { dailyBackup(db, backupDir); } catch (e) { console.error('자동 백업 실패:', e.message); }
    };
    runBackup();
    const backupTimer = setInterval(runBackup, 3600 * 1000);
    backupTimer.unref();
    server.on('close', () => clearInterval(backupTimer));
  }
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3000);
  // 기본은 이 컴퓨터에서만 접속. 호스팅 서비스에서는 HOST=0.0.0.0 으로 연다.
  const host = process.env.HOST ?? '127.0.0.1';
  const db = openDb(process.env.DB_PATH ?? 'data/pharmacy.db');
  createApp(db, {
    secureCookie: process.env.SECURE_COOKIE === '1',
    trustProxy: process.env.TRUST_PROXY === '1',
    backupDir: process.env.BACKUP_DIR ?? join(dirname(process.env.DB_PATH ?? 'data/pharmacy.db'), 'backups'),
    backupToken: process.env.BACKUP_TOKEN ?? null,
  }).listen(port, host, () => {
    console.log(`푸른약국: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  });
}

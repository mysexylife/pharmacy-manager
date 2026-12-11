import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as store from './store.js';
import { httpError } from './store.js';
import * as jobs from './jobs.js';
import { normalizeAspect, PRESET_ASPECTS } from './aspect.js';
import * as pp from './proposals.js';
import { exportProject, PRESETS } from './exporter.js';
import { handleMcpHttp, tokenOk, mcpStatus } from './mcp.js';

const PUBLIC = path.join(import.meta.dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.json': 'application/json' };

const send = (res, status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));

function readBody(req, limit = 600 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(httpError(413, '파일이 너무 큽니다')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, limit = 5 * 1024 * 1024) {
  const b = await readBody(req, limit);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch { throw httpError(400, 'JSON 형식 오류'); }
}

function serveFile(req, res, abs) {
  let st; try { st = fs.statSync(abs); } catch { return send(res, 404, { error: '파일 없음' }); }
  if (!st.isFile()) return send(res, 404, { error: '파일 없음' });
  const type = TYPES[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    const start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
    const end = m[1] && m[2] ? Number(m[2]) : st.size - 1;
    if (start > end || end >= st.size) return res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end();
    res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(abs, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' });
  fs.createReadStream(abs).pipe(res);
}

// ---- 선택적 비밀번호 로그인 (APP_PASSWORD 설정 시) ----
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
export function assertSafeBind(host, password) {
  const local = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!local && !password) throw new Error('localhost 밖으로 열려면 APP_PASSWORD(8자 이상)를 설정해야 합니다');
  if (password && password.length < 8) throw new Error('APP_PASSWORD 는 8자 이상이어야 합니다');
}
const LOGIN_HTML = (msg = '') => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>로그인</title>
<body style="background:#14161a;color:#e8eaee;font:15px system-ui;display:flex;min-height:100vh;align-items:center;justify-content:center"><form method="post" action="/login" style="background:#1d2026;padding:28px;border-radius:12px;width:300px">
<h3 style="margin-top:0">🎬 Shortdrama</h3>${msg ? `<p style="color:#ff6b6b">${msg}</p>` : ''}<input type="password" name="password" autofocus placeholder="비밀번호" style="width:100%;padding:10px;margin-bottom:10px;background:#252932;color:#fff;border:1px solid #333844;border-radius:6px"><button style="width:100%;padding:10px;background:#7c8cff;color:#fff;border:0;border-radius:6px">로그인</button></form>`;

const sse = new Set();
store.bus.on('change', (e) => { for (const r of sse) r.write(`data: ${JSON.stringify(e)}\n\n`); });

const ext = (name, fallback) => (path.extname(name || '').slice(1).toLowerCase() || fallback);
const AUDIO = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'], IMG = ['png', 'jpg', 'jpeg', 'webp'], VID = ['mp4', 'mov', 'webm', 'm4v'];
const needExt = (e, list, what) => { if (!list.includes(e)) throw httpError(400, `${what} 파일 형식이 아닙니다 (${list.join(', ')})`); return e; };
const fname = (req) => { try { return decodeURIComponent(req.headers['x-filename'] || ''); } catch { return ''; } };

const routes = [];
const R = (method, re, fn) => routes.push([method, new RegExp('^' + re + '$'), fn]);

R('GET', '/api/state', async () => ({ settings: store.publicSettings(await store.getSettings()), library: await store.getLibrary(), projects: await store.listProjects(), inbox: (await store.getInbox()).items.filter((i) => i.status === 'pending').length, presets: PRESETS, aspects: PRESET_ASPECTS }));
R('GET', '/api/settings', async () => store.publicSettings(await store.getSettings()));
R('PUT', '/api/settings', async ({ body }) => {
  await store.updateSettings((s) => {
    for (const k of ['openaiKey', 'falKey']) if (typeof body[k] === 'string' && body[k].trim()) s[k] = body[k].trim();
    for (const k of ['imageModel', 'imageQuality', 'imageSize', 'videoEndpoint']) if (typeof body[k] === 'string' && body[k].trim()) s[k] = body[k].trim();
    if (['real', 'mock'].includes(body.provider)) s.provider = body.provider;
    if (body.concurrency != null) s.concurrency = store.clampNum(Math.round(body.concurrency), 1, 20, 6);
    if (body.generateAudio != null) s.generateAudio = !!body.generateAudio;
    if (body.prices) {
      s.prices.image = store.clampNum(body.prices.image, 0, 100, s.prices.image);
      for (const r of ['480p', '720p', '1080p']) s.prices.video[r] = store.clampNum(body.prices.video?.[r], 0, 100, s.prices.video[r]);
    }
    if (body.connector) {
      if (body.connector.enabled != null) s.connector.enabled = !!body.connector.enabled;
      if (typeof body.connector.publicBase === 'string') s.connector.publicBase = body.connector.publicBase.trim().replace(/\/+$/, '');
    }
  });
  return store.publicSettings(await store.getSettings());
});
R('POST', '/api/clear-key', async ({ body }) => { await store.updateSettings((s) => { if (['openaiKey', 'falKey'].includes(body.key)) s[body.key] = ''; }); return { ok: true }; });

// 커넥터 토큰은 이 화면(localhost)에서만 볼 수 있다
R('GET', '/api/connector', async ({ ports }) => {
  const s = await store.getSettings();
  const tok = s.connector.token;
  const base = s.connector.publicBase;
  return { enabled: s.connector.enabled, localUrl: `http://127.0.0.1:${ports.main}/mcp`, tunnelTarget: `http://127.0.0.1:${ports.connector}`, remoteUrl: base ? `${base}/mcp/${tok}` : '', remotePathTemplate: `/mcp/${tok}`, hasPublicBase: !!base, lastCallAt: mcpStatus.lastAt, client: mcpStatus.client };
});
R('POST', '/api/connector/rotate', async () => { await store.updateSettings((s) => { s.connector.token = crypto.randomBytes(24).toString('hex'); }); return { ok: true }; });

R('GET', '/api/projects/([\\w-]+)', async ({ m }) => { const p = await store.getProject(m[1]); if (!p) throw httpError(404, '프로젝트 없음'); return p; });
R('POST', '/api/projects', async ({ body }) => store.createProject({ title: body.title, aspect: body.aspect == null ? '9:16' : normalizeAspect(body.aspect, null) || (() => { throw httpError(400, '화면비는 W:H 형식 (예: 16:9, 4:5)'); })() }));
R('PUT', '/api/projects/([\\w-]+)', async ({ m, body }) => store.updateProject(m[1], (p) => {
  if (typeof body.title === 'string') p.title = body.title;
  if (body.aspect != null) { const a = normalizeAspect(body.aspect, null); if (!a) throw httpError(400, '화면비는 W:H 형식 (예: 16:9, 4:5)'); p.aspect = a; }
  if (typeof body.plot === 'string') p.plot = body.plot;
  if (typeof body.script === 'string') p.script = body.script;
  if (body.musicVolume != null) p.musicVolume = store.clampNum(body.musicVolume, 0, 2, 0.25);
  if (body.origVolume != null) p.origVolume = store.clampNum(body.origVolume, 0, 2, 1);
}));
R('DELETE', '/api/projects/([\\w-]+)', async ({ m }) => { await store.deleteProject(m[1]); return { ok: true }; });

// 기존 JSON 가져오기 (Claude 연결 없이도 계속 사용 가능)
R('POST', '/api/import', async ({ body }) => { const pr = await pp.applyImport(body.json, body.projectId); return { projectId: pr.id }; });

// 컷
R('POST', '/api/projects/([\\w-]+)/cuts', async ({ m, body }) => store.updateProject(m[1], (p) => { p.cuts.push(store.makeCut({ ...body }, p.cuts.length)); }));
R('PUT', '/api/projects/([\\w-]+)/cuts/([\\w-]+)', async ({ m, body }) => store.updateProject(m[1], (p) => {
  const c = p.cuts.find((x) => x.id === m[2]); if (!c) throw httpError(404, '컷 없음');
  for (const k of ['dialogue', 'imagePrompt', 'videoPrompt', 'label']) if (typeof body[k] === 'string') c[k] = body[k];
  if (body.duration != null) c.duration = store.clampNum(body.duration, 1, 60, c.duration);
  if (body.refs != null) c.refs = store.normRefs(body.refs);
}));
R('DELETE', '/api/projects/([\\w-]+)/cuts/([\\w-]+)', async ({ m }) => store.updateProject(m[1], (p) => { p.cuts = p.cuts.filter((c) => c.id !== m[2]); }));
R('POST', '/api/projects/([\\w-]+)/move', async ({ m, body }) => store.updateProject(m[1], (p) => {
  const i = p.cuts.findIndex((c) => c.id === body.cutId), j = i + (body.dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= p.cuts.length) return;
  [p.cuts[i], p.cuts[j]] = [p.cuts[j], p.cuts[i]];
}));
R('POST', '/api/projects/([\\w-]+)/cuts/([\\w-]+)/select', async ({ m, body }) => store.updateProject(m[1], (p) => {
  const c = p.cuts.find((x) => x.id === m[2]); if (!c || !['image', 'video'].includes(body.kind)) throw httpError(400, '잘못된 요청');
  if (body.versionId !== null && !c[body.kind].versions.some((v) => v.id === body.versionId)) throw httpError(404, '버전 없음');
  c[body.kind].selected = body.versionId;
}));
// 파일 교체/업로드 → 새 버전으로 추가 (기존 버전 보존)
R('POST', '/api/projects/([\\w-]+)/cuts/([\\w-]+)/upload', async ({ m, req, url }) => {
  const kind = url.searchParams.get('kind'); if (!['image', 'video'].includes(kind)) throw httpError(400, 'kind 필요');
  const e = needExt(ext(fname(req), kind === 'image' ? 'png' : 'mp4'), kind === 'image' ? IMG : VID, kind === 'image' ? '이미지' : '영상');
  const rel = await store.writeAsset(`projects/${m[1]}/${kind}`, e, await readBody(req));
  return store.updateProject(m[1], (p) => {
    const c = p.cuts.find((x) => x.id === m[2]); if (!c) throw httpError(404, '컷 없음');
    const v = { id: store.uid('v_'), file: rel, prompt: '', source: 'upload', createdAt: new Date().toISOString() };
    c[kind].versions.push(v); c[kind].selected = v.id; c.status[kind] = 'done';
  });
});

// 생성: plan → (사용자 확인) → run
R('POST', '/api/projects/([\\w-]+)/generate/plan', async ({ m, body }) => jobs.plan(m[1], body));
R('POST', '/api/projects/([\\w-]+)/generate', async ({ m, body }) => {
  if (body.confirm !== true) throw httpError(400, '유료 생성은 확인(confirm) 후 실행됩니다');
  return jobs.enqueue(m[1], body);
});
R('POST', '/api/projects/([\\w-]+)/cancel', async ({ m }) => ({ cancelled: await jobs.cancelQueued(m[1]) }));
R('GET', '/api/jobs', async () => jobs.listJobs());

// 라이브러리
const REF_TYPES = ['character', 'background', 'prop', 'voice'];
const addRef = (l, { type, name, id, prompt = '', file = null }) => {
  if (!REF_TYPES.includes(type)) throw httpError(400, 'type 오류');
  const prefix = { character: 'C', background: 'B', prop: 'P', voice: 'V' }[type];
  id = (id || '').trim().toUpperCase();
  if (!id) { let n = 1; while (l.refs.some((r) => r.id === prefix + n)) n++; id = prefix + n; }
  if (!/^[A-Z0-9_가-힣-]{1,24}$/.test(id)) throw httpError(400, 'ID 형식 오류');
  if (l.refs.some((r) => r.id === id)) throw httpError(409, `이미 있는 ID: ${id}`);
  l.refs.push({ id, type, name: name || id, file, pendingFile: null, prompt, description: '', status: 'idle', error: '' });
};
// 파일과 함께 등록 (이미지/목소리)
R('POST', '/api/library', async ({ req, url }) => {
  const type = url.searchParams.get('type');
  if (!REF_TYPES.includes(type)) throw httpError(400, 'type 오류');
  const e = needExt(ext(fname(req), type === 'voice' ? 'mp3' : 'png'), type === 'voice' ? AUDIO : IMG, type === 'voice' ? '오디오' : '이미지');
  const rel = await store.writeAsset('library', e, await readBody(req));
  return store.updateLibrary((l) => addRef(l, { type, name: url.searchParams.get('name') || '', id: url.searchParams.get('id') || '', file: rel }));
});
// 이미지 없는 카드 등록 (프롬프트만) → 나중에 생성/첨부
R('POST', '/api/library/card', async ({ body }) => store.updateLibrary((l) => addRef(l, { type: body.type, name: String(body.name || ''), id: body.id || '', prompt: String(body.prompt || '') })));
R('POST', '/api/library/([\\w-]+)/image', async ({ m, req }) => {
  const rel = await store.writeAsset('library', needExt(ext(fname(req), 'png'), IMG, '이미지'), await readBody(req));
  return store.updateLibrary((l) => { const r = l.refs.find((x) => x.id === m[1]); if (!r) throw httpError(404, '없음'); r.file = rel; r.pendingFile = null; r.status = 'done'; });
});
R('POST', '/api/library/generate/plan', async ({ body }) => jobs.planRefs(body.ids));
R('POST', '/api/library/generate', async ({ body }) => { if (body.confirm !== true) throw httpError(400, '유료 생성은 확인(confirm) 후 실행됩니다'); return jobs.enqueueRefs(body.ids); });
R('POST', '/api/library/([\\w-]+)/use', async ({ m }) => store.updateLibrary((l) => { const r = l.refs.find((x) => x.id === m[1]); if (!r?.pendingFile) throw httpError(409, '확인할 새 이미지가 없습니다'); r.file = r.pendingFile; r.pendingFile = null; }));
R('POST', '/api/library/([\\w-]+)/discard', async ({ m }) => store.updateLibrary((l) => { const r = l.refs.find((x) => x.id === m[1]); if (r) r.pendingFile = null; }));
R('PUT', '/api/library/([\\w-]+)', async ({ m, body }) => store.updateLibrary((l) => {
  const r = l.refs.find((x) => x.id === m[1]); if (!r) throw httpError(404, '없음');
  if (typeof body.name === 'string') r.name = body.name;
  if (typeof body.description === 'string') r.description = body.description;
  if (typeof body.prompt === 'string') r.prompt = body.prompt;
}));
R('DELETE', '/api/library/([\\w-]+)', async ({ m }) => store.updateLibrary((l) => { l.refs = l.refs.filter((r) => r.id !== m[1]); }));

// Claude 요청함
R('GET', '/api/inbox', async () => {
  const items = (await store.getInbox()).items;
  for (const it of items) if (it.type === 'generate' && it.status === 'pending') it.plan = await jobs.plan(it.payload.projectId, { cutIds: it.payload.cutIds, kind: it.payload.kind, resolution: it.payload.resolution }).catch(() => null);
  return items;
});
R('POST', '/api/inbox/([\\w-]+)/apply', async ({ m }) => pp.applyProposal(m[1]));
R('POST', '/api/inbox/([\\w-]+)/reject', async ({ m }) => { await pp.rejectProposal(m[1]); return { ok: true }; });

// 음악 / 내보내기
R('POST', '/api/projects/([\\w-]+)/music', async ({ m, req }) => {
  const name = fname(req);
  const rel = await store.writeAsset(`projects/${m[1]}/music`, needExt(ext(name, 'mp3'), AUDIO, '오디오'), await readBody(req));
  return store.updateProject(m[1], (p) => { p.music = { file: rel, name: name || 'music' }; });
});
R('DELETE', '/api/projects/([\\w-]+)/music', async ({ m }) => store.updateProject(m[1], (p) => { p.music = null; }));
R('POST', '/api/projects/([\\w-]+)/export', async ({ m, body }) => exportProject(m[1], { quality: String(body.quality || 'draft') }));

async function handleApi(req, res, ports) {
  const url = new URL(req.url, 'http://x');
  for (const [method, re, fn] of routes) {
    if (method !== req.method) continue;
    const m = re.exec(url.pathname); if (!m) continue;
    const needsBody = ['POST', 'PUT', 'DELETE'].includes(method) && !/\/(upload|music)$|^\/api\/library$|^\/api\/library\/[\w-]+\/image$/.test(url.pathname);
    const body = needsBody ? await readJson(req) : {};
    return send(res, 200, await fn({ m, body, req, url, ports }));
  }
  throw httpError(404, 'API 없음');
}

export function createApp({ host = '127.0.0.1', password = '' } = {}) {
  const ports = { main: 0, connector: 0 };
  const sessions = new Map(); // 토큰 -> 만료 시각 (메모리, 재시작하면 다시 로그인)
  const loginFails = new Map();
  const cookieOf = (req) => /(?:^|;\s*)sd_session=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
  const loggedIn = (req) => { const t = cookieOf(req); const exp = t && sessions.get(t); if (exp && exp > Date.now()) return true; if (t) sessions.delete(t); return false; };

  const main = http.createServer(async (req, res) => {
    try {
      // DNS 리바인딩/교차 출처 방어: localhost 호스트만, 다른 Origin의 쓰기 요청 차단
      const hostname = (req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      if (!password && !['localhost', '127.0.0.1', '::1'].includes(hostname)) return send(res, 403, { error: 'localhost에서만 접근할 수 있습니다' });
      const origin = req.headers.origin;
      if (origin && req.method !== 'GET' && new URL(origin).host !== req.headers.host) return send(res, 403, { error: '허용되지 않은 출처' });
      const url = new URL(req.url, 'http://x');
      if (password) {
        if (url.pathname === '/login' && req.method === 'POST') {
          const ip = req.socket.remoteAddress, now = Date.now(), f = loginFails.get(ip);
          if (f && f.n >= 5 && now - f.t < 60_000) return res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' }).end(LOGIN_HTML('시도가 너무 많습니다. 1분 뒤 다시 시도하세요.'));
          const given = new URLSearchParams((await readBody(req, 4096)).toString()).get('password') || '';
          if (!tokenOk(given, password)) {
            loginFails.set(ip, { n: (f && now - f.t < 60_000 ? f.n : 0) + 1, t: now });
            return res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(LOGIN_HTML('비밀번호가 맞지 않습니다'));
          }
          loginFails.delete(ip);
          const tok = crypto.randomBytes(32).toString('hex'); sessions.set(tok, now + 7 * 864e5);
          const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
          return res.writeHead(303, { Location: '/', 'Set-Cookie': `sd_session=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure}` }).end();
        }
        if (url.pathname === '/login') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(LOGIN_HTML());
        if (url.pathname === '/logout') { sessions.delete(cookieOf(req)); return res.writeHead(303, { Location: '/login', 'Set-Cookie': 'sd_session=; Max-Age=0; Path=/' }).end(); }
        if (!loggedIn(req)) return url.pathname.startsWith('/api/') || url.pathname.startsWith('/files/') ? send(res, 401, { error: '로그인이 필요합니다' }) : res.writeHead(303, { Location: '/login' }).end();
        // 원격 접속 모드에서는 인증 없는 로컬 MCP 경로를 이 컴퓨터 밖에 열지 않는다 (원격 Claude는 커넥터 포트 사용)
        if (url.pathname === '/mcp' && !LOOPBACK.includes(req.socket.remoteAddress)) return send(res, 404, {});
      }
      if (url.pathname === '/mcp') return await handleMcpHttp(req, res, req.method === 'POST' ? await readJson(req) : null);
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }).write(': ok\n\n');
        sse.add(res); req.on('close', () => sse.delete(res)); return;
      }
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, ports);
      if (url.pathname.startsWith('/files/')) {
        const rel = decodeURIComponent(url.pathname.slice(7));
        if (!/^(projects|library)\//.test(rel)) return send(res, 403, { error: '접근 불가' });
        return serveFile(req, res, store.absPath(rel));
      }
      const f = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
      if (!f.startsWith(PUBLIC)) return send(res, 403, {});
      return serveFile(req, res, f);
    } catch (e) {
      if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    }
  });

  // Claude 웹 커넥터용: 이 포트만 터널(cloudflared/ngrok 등)에 연결한다. UI·API·API 키는 이 포트에서 접근 불가.
  const failures = new Map();
  const connector = http.createServer(async (req, res) => {
    try {
      const ip = req.socket.remoteAddress, now = Date.now();
      const f = failures.get(ip);
      if (f && f.n >= 20 && now - f.t < 60_000) return send(res, 429, { error: 'too many attempts' });
      const s = await store.getSettings();
      const url = new URL(req.url, 'http://x');
      const m = /^\/mcp\/([0-9a-f]+)$/.exec(url.pathname);
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      const given = m ? m[1] : url.pathname === '/mcp' ? bearer : null;
      if (!s.connector.enabled || !tokenOk(given, s.connector.token)) {
        failures.set(ip, { n: (f && now - f.t < 60_000 ? f.n : 0) + 1, t: now });
        return send(res, given === null && !m ? 404 : 401, { error: 'unauthorized' });
      }
      return await handleMcpHttp(req, res, req.method === 'POST' ? await readJson(req) : null);
    } catch (e) {
      if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    }
  });

  return {
    ports, main, connector,
    async listen(mainPort = 0, connPort = 0) {
      await Promise.all([[main, mainPort, host], [connector, connPort, process.env.CONNECTOR_HOST || '127.0.0.1']].map(([s, p, h]) => new Promise((r, j) => { s.once('error', j); s.listen(p, h, r); })));
      ports.main = main.address().port; ports.connector = connector.address().port;
      return ports;
    },
    close() { for (const r of sse) r.end(); sse.clear(); main.close(); connector.close(); main.closeAllConnections?.(); connector.closeAllConnections?.(); },
  };
}

// Windows 경로(C:\\...)도 처리하도록 pathToFileURL 로 비교
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const mainPort = Number(process.env.PORT || 4800), connPort = Number(process.env.CONNECTOR_PORT || mainPort + 1);
  await jobs.recover();
  const host = process.env.HOST || '127.0.0.1', password = process.env.APP_PASSWORD || '';
  assertSafeBind(host, password);
  const app = createApp({ host, password });
  await app.listen(mainPort, connPort);
  console.log(`shortdrama 앱:    http://localhost:${app.ports.main}${password ? '  (비밀번호 로그인 켜짐)' : ''}`);
  console.log(`Claude Code MCP: http://127.0.0.1:${app.ports.main}/mcp   (이 컴퓨터 전용)`);
  console.log(`원격 커넥터 포트:  http://127.0.0.1:${app.ports.connector}  → 터널로 공개 HTTPS 주소를 연결하세요 (README 참고)`);
}

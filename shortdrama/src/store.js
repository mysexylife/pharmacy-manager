// 파일 기반 저장소: data/settings.json, data/library.json, data/inbox.json, data/projects/<id>/project.json
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { normalizeAspect } from './aspect.js';

export const DATA = path.resolve(process.env.SHORTDRAMA_DATA || path.join(import.meta.dirname, '..', 'data'));
export const bus = new EventEmitter();
bus.setMaxListeners(100);

export const uid = (p = '') => p + crypto.randomBytes(5).toString('hex');

const DEFAULT_SETTINGS = () => ({
  provider: 'real', // 'real' | 'mock' (mock: API 키 없이 흐름만 점검)
  openaiKey: '',
  falKey: '',
  imageModel: 'gpt-image-1.5',
  imageQuality: 'medium',
  imageSize: '1024x1536',
  videoEndpoint: 'fal-ai/bytedance/seedance/v1.5/pro/image-to-video',
  generateAudio: true,
  concurrency: 6,
  // 예상 비용 계산용 추정 단가(USD). 공급사 요금표를 확인해 직접 수정하세요.
  prices: { image: 0.05, video: { '480p': 0.025, '720p': 0.052, '1080p': 0.12 } },
  connector: { enabled: true, token: crypto.randomBytes(24).toString('hex'), publicBase: '' },
});

const p = (...a) => path.join(DATA, ...a);

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
async function writeJson(file, data, mode) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), mode ? { mode } : undefined);
  await fs.rename(tmp, file);
}

const locks = new Map();
export function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(() => fn());
  locks.set(key, next.catch(() => {}));
  return next;
}

// ---------- settings ----------
export async function getSettings() {
  const s = await readJson(p('settings.json'), null);
  const def = DEFAULT_SETTINGS();
  if (!s) { await writeJson(p('settings.json'), def, 0o600); return def; }
  const merged = { ...def, ...s, prices: { ...def.prices, ...(s.prices || {}), video: { ...def.prices.video, ...(s.prices?.video || {}) } }, connector: { ...def.connector, ...(s.connector || {}) } };
  merged.openaiKey = merged.openaiKey || process.env.OPENAI_API_KEY || '';
  merged.falKey = merged.falKey || process.env.FAL_KEY || '';
  return merged;
}
export function updateSettings(mutator) {
  return withLock('settings', async () => {
    const s = await getSettings();
    await mutator(s);
    await writeJson(p('settings.json'), s, 0o600);
    return s;
  });
}
export function publicSettings(s) {
  const { openaiKey, falKey, connector, ...rest } = s;
  return { ...rest, hasOpenaiKey: !!openaiKey, hasFalKey: !!falKey, connector: { enabled: connector.enabled, publicBase: connector.publicBase } };
}

// ---------- library (캐릭터/배경/목소리 레퍼런스) ----------
export const getLibrary = () => readJson(p('library.json'), { refs: [] });
export function updateLibrary(mutator) {
  return withLock('library', async () => {
    const lib = await getLibrary();
    await mutator(lib);
    await writeJson(p('library.json'), lib);
    bus.emit('change', { scope: 'library' });
    return lib;
  });
}

// ---------- inbox (Claude가 보낸 요청) ----------
export const getInbox = () => readJson(p('inbox.json'), { items: [] });
export function updateInbox(mutator) {
  return withLock('inbox', async () => {
    const inbox = await getInbox();
    const r = await mutator(inbox);
    await writeJson(p('inbox.json'), inbox);
    bus.emit('change', { scope: 'inbox' });
    return r;
  });
}

// ---------- projects ----------
export function makeCut(c = {}, i = 0) {
  return {
    id: uid('c_'),
    label: c.label || String(i + 1),
    duration: clampNum(c.duration, 1, 60, 5),
    dialogue: str(c.dialogue),
    imagePrompt: str(c.imagePrompt),
    videoPrompt: str(c.videoPrompt),
    refs: normRefs(c.refs),
    image: { versions: [], selected: null },
    video: { versions: [], selected: null },
    status: { image: 'idle', video: 'idle', error: { image: '', video: '' } },
  };
}
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
export const clampNum = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
export function normRefs(r) {
  const arr = Array.isArray(r) ? r : typeof r === 'string' ? r.split(/[,\s]+/) : [];
  return [...new Set(arr.map((x) => str(x).trim().toUpperCase()).filter(Boolean))];
}

export async function listProjects() {
  let ids = [];
  try { ids = await fs.readdir(p('projects')); } catch { /* none */ }
  const out = [];
  for (const id of ids) {
    const pr = await readJson(p('projects', id, 'project.json'), null);
    if (pr) out.push({ id: pr.id, title: pr.title, cuts: pr.cuts.length, updatedAt: pr.updatedAt });
  }
  return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}
export const getProject = (id) => readJson(p('projects', safeId(id), 'project.json'), null);
const safeId = (id) => { if (!/^[\w-]+$/.test(String(id))) throw httpError(400, '잘못된 ID'); return id; };

export async function createProject({ title = '새 프로젝트', plot = '', script = '', cuts = [], aspect = '9:16' } = {}) {
  const pr = { id: uid('p_'), aspect: normalizeAspect(aspect), title: str(title) || '새 프로젝트', plot: str(plot), script: str(script), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), cuts: cuts.map(makeCut), music: null, musicVolume: 0.25, origVolume: 1, exports: [] };
  await writeJson(p('projects', pr.id, 'project.json'), pr);
  bus.emit('change', { scope: 'project', id: pr.id });
  return pr;
}
export function updateProject(id, mutator) {
  safeId(id);
  return withLock('project:' + id, async () => {
    const pr = await getProject(id);
    if (!pr) throw httpError(404, '프로젝트를 찾을 수 없습니다');
    await mutator(pr);
    pr.updatedAt = new Date().toISOString();
    await writeJson(p('projects', id, 'project.json'), pr);
    bus.emit('change', { scope: 'project', id });
    return pr;
  });
}
export async function deleteProject(id) {
  await fs.rm(p('projects', safeId(id)), { recursive: true, force: true });
  bus.emit('change', { scope: 'project', id });
}

// ---------- assets ----------
export async function writeAsset(relDir, ext, buf) {
  const rel = path.posix.join(relDir, uid('f_') + '.' + ext.replace(/[^\w]/g, '').toLowerCase());
  await fs.mkdir(path.dirname(p(rel)), { recursive: true });
  await fs.writeFile(p(rel), buf);
  return rel;
}
export const absPath = (rel) => {
  const abs = path.resolve(DATA, rel);
  if (!abs.startsWith(DATA + path.sep)) throw httpError(400, '잘못된 경로');
  return abs;
};

export function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
export { writeJson, readJson };

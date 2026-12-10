// 컷 단위 생성 작업 큐: 동시 실행 한도(설정값), 컷별 상태, 실패 컷만 재실행, 버전 이력 보존
import * as store from './store.js';
import * as prov from './providers.js';
import { imageSize, videoAspect } from './aspect.js';

const queue = [];
const live = new Map(); // jobId -> job
let running = 0;
export const stats = { maxRunning: 0 };

export const clampRes = (r) => (['480p', '720p', '1080p'].includes(r) ? r : '480p');
export const clipSeconds = (d) => Math.min(12, Math.max(4, Math.round(d))); // Seedance 1.5 Pro 허용 길이(4~12초) 가정 — 미검증

export function listJobs() {
  return [...live.values()].map(({ id, projectId, cutId, kind, state, error }) => ({ id, projectId, cutId, kind, state, error }));
}

// 유료 호출 전 확인용 계획: 실행될 컷, 건너뛸 컷(사유), 예상 비용
export async function plan(projectId, { cutIds, kind, resolution }) {
  const pr = await store.getProject(projectId);
  if (!pr) throw store.httpError(404, '프로젝트 없음');
  const s = await store.getSettings();
  const res = clampRes(resolution);
  const items = [], skipped = [];
  for (const id of cutIds || []) {
    const c = pr.cuts.find((x) => x.id === id);
    if (!c) { skipped.push({ cutId: id, reason: '컷 없음' }); continue; }
    if (kind === 'image' && !c.imagePrompt.trim()) { skipped.push({ cutId: id, label: c.label, reason: '이미지 프롬프트 없음' }); continue; }
    if (kind === 'video' && !c.image.selected) { skipped.push({ cutId: id, label: c.label, reason: '선택된 이미지 없음' }); continue; }
    if (['queued', 'running'].includes(c.status[kind])) { skipped.push({ cutId: id, label: c.label, reason: '이미 진행 중' }); continue; }
    const cost = kind === 'image' ? s.prices.image : s.prices.video[res] * clipSeconds(c.duration);
    items.push({ cutId: id, label: c.label, seconds: kind === 'video' ? clipSeconds(c.duration) : undefined, cost });
  }
  return { kind, resolution: res, concurrency: s.concurrency, provider: s.provider, items, skipped, estimatedCost: Number(items.reduce((a, i) => a + i.cost, 0).toFixed(3)) };
}

export async function enqueue(projectId, { cutIds, kind, resolution }) {
  const pl = await plan(projectId, { cutIds, kind, resolution });
  const ids = pl.items.map((i) => i.cutId);
  await store.updateProject(projectId, (pr) => {
    for (const c of pr.cuts) if (ids.includes(c.id)) { c.status[kind] = 'queued'; c.status.error[kind] = ''; }
  });
  for (const id of ids) {
    const job = { id: store.uid('j_'), projectId, cutId: id, kind, resolution: pl.resolution, state: 'queued', error: '' };
    live.set(job.id, job); queue.push(job);
  }
  pump();
  return pl;
}

export async function cancelQueued(projectId) {
  const gone = queue.filter((j) => j.projectId === projectId).splice(0);
  for (const j of gone) { queue.splice(queue.indexOf(j), 1); live.delete(j.id); }
  if (gone.length) await store.updateProject(projectId, (pr) => {
    for (const j of gone) { const c = pr.cuts.find((x) => x.id === j.cutId); if (c) c.status[j.kind] = 'idle'; }
  });
  return gone.length;
}

async function pump() {
  const { concurrency } = await store.getSettings();
  while (running < Math.max(1, Math.min(20, concurrency)) && queue.length) {
    const job = queue.shift();
    running++; stats.maxRunning = Math.max(stats.maxRunning, running);
    runJob(job).finally(() => { running--; setTimeout(() => live.delete(job.id), 60_000).unref?.(); pump(); });
  }
}

async function runJob(job) {
  if (job.type === 'ref') return runRefJob(job);
  const { projectId, cutId, kind } = job;
  try {
    job.state = 'running';
    await store.updateProject(projectId, (pr) => { const c = pr.cuts.find((x) => x.id === cutId); if (c) c.status[kind] = 'running'; });
    const [pr, s, lib] = await Promise.all([store.getProject(projectId), store.getSettings(), store.getLibrary()]);
    const cut = pr?.cuts.find((c) => c.id === cutId);
    if (!cut) throw new Error('컷이 삭제되었습니다');
    const mock = s.provider === 'mock';
    let out, usedPrompt;
    if (kind === 'image') {
      const refs = cut.refs.map((id) => lib.refs.find((r) => r.id === id)).filter(Boolean);
      const imgRefs = refs.filter((r) => r.type !== 'voice' && r.file);
      usedPrompt = cut.imagePrompt + (imgRefs.length ? `\n\n[레퍼런스 이미지 ${imgRefs.map((r, i) => `${i + 1}=${r.id}(${r.name})`).join(', ')} 의 외형·배경을 일관되게 유지]` : '');
      const sz = { ...s, imageSize: imageSize(pr.aspect) };
      out = mock ? await prov.mockImage({ prompt: usedPrompt }) : await prov.openaiImage({ settings: sz, prompt: usedPrompt, refFiles: imgRefs.map((r) => r.file).filter(Boolean) });
    } else {
      const imgV = cut.image.versions.find((v) => v.id === cut.image.selected);
      if (!imgV) throw new Error('선택된 이미지가 없습니다');
      usedPrompt = cut.videoPrompt || cut.imagePrompt;
      const dialogue = cut.dialogue ? `\n대사: "${cut.dialogue}"` : '';
      const args = { settings: s, prompt: usedPrompt + dialogue, imageFile: imgV.file, resolution: job.resolution, duration: clipSeconds(cut.duration), generateAudio: s.generateAudio, aspect: videoAspect(pr.aspect) };
      out = mock ? await prov.mockVideo(args) : await prov.falVideo(args);
    }
    const rel = await store.writeAsset(`projects/${projectId}/${kind}`, out.ext, out.buf);
    await store.updateProject(projectId, (p2) => {
      const c = p2.cuts.find((x) => x.id === cutId);
      if (!c) return;
      const v = { id: store.uid('v_'), file: rel, prompt: usedPrompt, source: 'generated', resolution: kind === 'video' ? job.resolution : undefined, imageVersion: kind === 'video' ? c.image.selected : undefined, createdAt: new Date().toISOString() };
      c[kind].versions.push(v);
      c[kind].selected = v.id; // 새 버전을 선택하되 이전 버전은 이력에 남김
      c.status[kind] = 'done'; c.status.error[kind] = '';
    });
    job.state = 'done';
  } catch (e) {
    job.state = 'failed'; job.error = e.message;
    await store.updateProject(projectId, (pr) => {
      const c = pr.cuts.find((x) => x.id === cutId);
      if (c) { c.status[kind] = 'failed'; c.status.error[kind] = e.message.slice(0, 500); }
    }).catch(() => {});
  }
}

// ---- 인물·배경 카드 이미지 생성 (결과는 '확인 필요' 후보로 두고, 사용자가 '이 이미지 사용'을 눌러야 확정) ----
export async function planRefs(ids) {
  const [lib, s] = await Promise.all([store.getLibrary(), store.getSettings()]);
  const items = [], skipped = [];
  for (const id of ids || []) {
    const r = lib.refs.find((x) => x.id === id);
    if (!r || r.type === 'voice') skipped.push({ refId: id, reason: '생성 불가 유형' });
    else if (!r.prompt?.trim()) skipped.push({ refId: id, reason: '이미지 프롬프트 없음' });
    else if (['queued', 'running'].includes(r.status)) skipped.push({ refId: id, reason: '이미 진행 중' });
    else items.push({ refId: id, cost: s.prices.image });
  }
  return { items, skipped, concurrency: s.concurrency, provider: s.provider, estimatedCost: Number(items.reduce((a, i) => a + i.cost, 0).toFixed(3)) };
}
export async function enqueueRefs(ids) {
  const pl = await planRefs(ids);
  const go = pl.items.map((i) => i.refId);
  await store.updateLibrary((l) => { for (const r of l.refs) if (go.includes(r.id)) { r.status = 'queued'; r.error = ''; } });
  for (const refId of go) { const job = { id: store.uid('j_'), type: 'ref', refId, state: 'queued' }; live.set(job.id, job); queue.push(job); }
  pump();
  return pl;
}
async function runRefJob(job) {
  const setStatus = (fn) => store.updateLibrary((l) => { const r = l.refs.find((x) => x.id === job.refId); if (r) fn(r); });
  try {
    job.state = 'running';
    await setStatus((r) => { r.status = 'running'; });
    const [lib, s] = await Promise.all([store.getLibrary(), store.getSettings()]);
    const ref = lib.refs.find((x) => x.id === job.refId);
    if (!ref) throw new Error('카드가 삭제되었습니다');
    const out = s.provider === 'mock' ? await prov.mockImage({ prompt: ref.prompt }) : await prov.openaiImage({ settings: s, prompt: ref.prompt, refFiles: [] });
    const rel = await store.writeAsset('library', out.ext, out.buf);
    await setStatus((r) => { r.pendingFile = rel; r.status = 'done'; r.error = ''; });
    job.state = 'done';
  } catch (e) {
    job.state = 'failed'; job.error = e.message;
    await setStatus((r) => { r.status = 'failed'; r.error = e.message.slice(0, 500); }).catch(() => {});
  }
}

// 서버 재시작 시 중단된 상태 정리
export async function recover() {
  await store.updateLibrary((l) => { for (const r of l.refs) if (['queued', 'running'].includes(r.status)) { r.status = 'failed'; r.error = '서버 재시작으로 중단됨'; } });
  for (const { id } of await store.listProjects()) {
    await store.updateProject(id, (pr) => {
      for (const c of pr.cuts) for (const k of ['image', 'video']) if (['queued', 'running'].includes(c.status[k])) { c.status[k] = 'failed'; c.status.error[k] = '서버 재시작으로 중단됨'; }
    });
  }
}

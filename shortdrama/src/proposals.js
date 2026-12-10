// Claude가 보낸 요청(프로젝트 전달·순서/길이 변경·프롬프트 수정)을 검증·보관·적용한다.
import * as store from './store.js';
import { httpError, makeCut, clampNum, normRefs } from './store.js';

const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] != null) return o[k]; return undefined; };

// JSON 가져오기 / submit_project 공통 정규화 (camelCase·snake_case·한글 키 허용)
export function normalizeImport(raw) {
  if (!raw || typeof raw !== 'object') throw httpError(400, 'JSON 객체가 필요합니다');
  const cutsIn = raw.cuts || raw.shots || raw['샷리스트'];
  if (!Array.isArray(cutsIn) || !cutsIn.length) throw httpError(400, 'cuts 배열이 비어 있습니다');
  if (cutsIn.length > 200) throw httpError(400, '컷은 최대 200개입니다');
  const cuts = cutsIn.map((c, i) => {
    if (!c || typeof c !== 'object') throw httpError(400, `cuts[${i}]가 객체가 아닙니다`);
    return {
      label: String(pick(c, 'label', 'id', 'no', 'shot') ?? i + 1),
      duration: clampNum(pick(c, 'duration', 'seconds', '길이'), 1, 60, 5),
      dialogue: pick(c, 'dialogue', 'line', '대사') ?? '',
      imagePrompt: pick(c, 'imagePrompt', 'image_prompt', '이미지프롬프트') ?? '',
      videoPrompt: pick(c, 'videoPrompt', 'video_prompt', '영상프롬프트') ?? '',
      refs: normRefs(pick(c, 'refs', 'references', 'refIds', 'ref_ids', '레퍼런스')),
    };
  });
  return { title: raw.title || raw['제목'] || '', plot: raw.plot || raw['플롯'] || '', script: raw.script || raw['대본'] || '', cuts };
}

export async function applyImport(payload, projectId) {
  const n = normalizeImport(payload);
  if (projectId) {
    return store.updateProject(projectId, (pr) => {
      pr.cuts.push(...n.cuts.map((c, i) => makeCut(c, pr.cuts.length + i)));
      if (n.plot) pr.plot = n.plot;
      if (n.script) pr.script = n.script;
    });
  }
  return store.createProject({ title: n.title || '새 프로젝트', plot: n.plot, script: n.script, cuts: n.cuts });
}

const findCut = (pr, key) => pr.cuts.find((c) => c.id === key) || pr.cuts.find((c) => c.label === String(key));

export function planReorder(pr, { order, durations = {} }) {
  if (!Array.isArray(order) || !order.length) throw httpError(400, 'order 배열이 필요합니다 (컷 id 목록)');
  const seen = new Set(); const ids = [];
  for (const k of order) {
    const c = findCut(pr, k);
    if (!c) throw httpError(400, `알 수 없는 컷: ${k}`);
    if (seen.has(c.id)) throw httpError(400, `중복된 컷: ${k}`);
    seen.add(c.id); ids.push(c.id);
  }
  const dur = {};
  for (const [k, v] of Object.entries(durations || {})) {
    const c = findCut(pr, k);
    if (!c) throw httpError(400, `durations에 알 수 없는 컷: ${k}`);
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1 || n > 60) throw httpError(400, `길이는 1~60초: ${k}=${v}`);
    dur[c.id] = n;
  }
  const rest = pr.cuts.filter((c) => !seen.has(c.id)).map((c) => c.id); // 언급 안 된 컷은 뒤에 유지(삭제 아님)
  return { order: [...ids, ...rest], durations: dur };
}

export function planEdits(pr, edits) {
  if (!edits || typeof edits !== 'object') throw httpError(400, 'edits 객체가 필요합니다');
  const out = {};
  for (const [k, v] of Object.entries(edits)) {
    const c = findCut(pr, k);
    if (!c) throw httpError(400, `알 수 없는 컷: ${k}`);
    const e = {};
    if (v.dialogue != null) e.dialogue = String(v.dialogue);
    if (v.imagePrompt != null) e.imagePrompt = String(v.imagePrompt);
    if (v.videoPrompt != null) e.videoPrompt = String(v.videoPrompt);
    if (v.refs != null) e.refs = normRefs(v.refs);
    out[c.id] = e;
  }
  return out;
}

export async function addProposal(type, payload, note = '') {
  let stored = payload;
  if (type === 'import') {
    const n = normalizeImport(payload.project);
    if (payload.projectId && !(await store.getProject(payload.projectId))) throw httpError(404, '프로젝트 없음');
    stored = { projectId: payload.projectId || null, project: n };
  } else if (type === 'reorder' || type === 'edit') {
    const pr = await store.getProject(payload.projectId);
    if (!pr) throw httpError(404, '프로젝트 없음');
    stored = type === 'reorder'
      ? { projectId: pr.id, ...planReorder(pr, payload) }
      : { projectId: pr.id, edits: planEdits(pr, payload.edits) };
  } else throw httpError(400, '알 수 없는 요청 유형');
  const item = { id: store.uid('r_'), type, note: String(note || '').slice(0, 2000), payload: stored, status: 'pending', createdAt: new Date().toISOString() };
  await store.updateInbox((ib) => { ib.items.unshift(item); ib.items = ib.items.slice(0, 200); });
  return item;
}

export async function applyProposal(id) {
  const ib = await store.getInbox();
  const item = ib.items.find((x) => x.id === id);
  if (!item) throw httpError(404, '요청 없음');
  if (item.status !== 'pending') throw httpError(409, '이미 처리된 요청');
  let result;
  if (item.type === 'import') {
    const pr = await applyImport(item.payload.project, item.payload.projectId);
    result = { projectId: pr.id };
  } else if (item.type === 'reorder') {
    const { projectId, order, durations } = item.payload;
    // 적용 시점의 프로젝트로 다시 검증 (그 사이 컷이 삭제됐을 수 있음)
    await store.updateProject(projectId, (pr) => {
      const plan = planReorder(pr, { order, durations });
      const byId = new Map(pr.cuts.map((c) => [c.id, c]));
      pr.cuts = plan.order.map((cid) => byId.get(cid)); // 컷 객체 그대로 → 이미지·영상·버전 유지
      for (const [cid, d] of Object.entries(plan.durations)) byId.get(cid).duration = d;
    });
    result = { projectId };
  } else {
    const { projectId, edits } = item.payload;
    await store.updateProject(projectId, (pr) => {
      planEdits(pr, edits);
      for (const [cid, e] of Object.entries(edits)) Object.assign(pr.cuts.find((c) => c.id === cid), e);
    });
    result = { projectId };
  }
  await store.updateInbox((ib2) => { const x = ib2.items.find((i) => i.id === id); x.status = 'applied'; x.appliedAt = new Date().toISOString(); x.result = result; });
  return result;
}

export async function rejectProposal(id) {
  await store.updateInbox((ib) => {
    const x = ib.items.find((i) => i.id === id);
    if (!x) throw httpError(404, '요청 없음');
    if (x.status === 'pending') x.status = 'rejected';
  });
}

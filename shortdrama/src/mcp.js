// 최소 MCP 서버 (Streamable HTTP, JSON 응답). 의존성 없음.
// 노출 범위: 프로젝트 읽기 + "요청 보내기"만. 생성(유료 호출)·API 키·파일 삭제는 어떤 도구로도 불가.
import crypto from 'node:crypto';
import * as store from './store.js';
import * as pp from './proposals.js';

const SERVER_INFO = { name: 'shortdrama', version: '0.1.0' };
const INSTRUCTIONS = `AI 숏드라마 제작 앱 연결입니다.
흐름: list_projects → get_project 로 현재 컷(id, 길이, 대사, 프롬프트, refs)을 읽고, 변경은 submit_project / propose_reorder / propose_cut_edits 로 "요청"을 보냅니다.
요청은 사용자가 앱의 'Claude 요청' 탭에서 검토·적용해야 반영됩니다. 이미지·영상 생성은 앱에서 사용자가 직접 실행합니다.
refs 에는 라이브러리 레퍼런스 ID(예: C1 캐릭터, B1 배경, V1 목소리)를 넣으세요. list_references 로 확인할 수 있습니다.`;

const cutSchema = {
  type: 'object',
  properties: {
    label: { type: 'string', description: '컷 번호/이름 (예: S01)' },
    duration: { type: 'number', description: '컷 길이(초), 1~60' },
    dialogue: { type: 'string', description: '컷 대사' },
    imagePrompt: { type: 'string', description: '이미지(GPT Image) 프롬프트' },
    videoPrompt: { type: 'string', description: '영상(Seedance) 프롬프트: 움직임·카메라' },
    refs: { type: 'array', items: { type: 'string' }, description: '레퍼런스 ID 목록 (예: ["C1","B2"])' },
  },
  required: ['imagePrompt'],
};
const TOOLS = [
  { name: 'list_projects', description: '앱에 있는 프로젝트 목록', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_project', description: '프로젝트의 플롯·대본·컷 목록(순서, 길이, 대사, 프롬프트, refs, 생성 상태)을 읽는다. 컷 변경 요청 전에 반드시 호출.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'list_references', description: '라이브러리의 캐릭터/배경/목소리 레퍼런스 ID 목록', inputSchema: { type: 'object', properties: {} } },
  { name: 'submit_project', description: '플롯·대본·샷 리스트를 앱으로 보낸다. projectId 없으면 새 프로젝트 요청, 있으면 기존 프로젝트 끝에 컷 추가 요청.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, title: { type: 'string' }, plot: { type: 'string' }, script: { type: 'string' }, references: { type: 'array', description: '새로 등록할 인물·배경·소품 카드 (이미지는 앱에서 생성/첨부)', items: { type: 'object', properties: { id: { type: 'string', description: 'C1, B1, P1 …' }, type: { type: 'string', enum: ['character', 'background', 'prop'] }, name: { type: 'string' }, prompt: { type: 'string', description: '캐릭터 시트/배경 시트 이미지 프롬프트' } }, required: ['id', 'type', 'name'] } }, cuts: { type: 'array', items: cutSchema }, note: { type: 'string' } }, required: ['cuts'] } },
  { name: 'propose_reorder', description: '컷 순서와 길이 변경안. 적용해도 기존 이미지·영상·버전 이력은 유지되고 순서와 길이만 바뀐다. order 는 새 순서의 컷 id(또는 label) 전체 목록.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, order: { type: 'array', items: { type: 'string' } }, durations: { type: 'object', additionalProperties: { type: 'number' }, description: '{컷id: 초}' }, note: { type: 'string' } }, required: ['projectId', 'order'] } },
  { name: 'request_generation', description: '컷의 이미지 또는 영상 생성을 "요청"한다. 실제 생성·과금은 사용자가 앱 Claude 요청 탭에서 비용을 확인하고 승인해야 시작된다. 영상은 컷에 선택된 이미지가 있어야 한다.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, kind: { type: 'string', enum: ['image', 'video'] }, cuts: { type: 'array', items: { type: 'string' }, description: '컷 id 또는 label 목록' }, resolution: { type: 'string', enum: ['480p', '720p', '1080p'], description: '영상 해상도 (기본 480p 초안)' }, note: { type: 'string' } }, required: ['projectId', 'kind', 'cuts'] } },
  { name: 'propose_cut_edits', description: '특정 컷의 대사·프롬프트·refs 수정안 (기존 버전은 유지, 재생성은 사용자가 결정).', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, edits: { type: 'object', additionalProperties: { type: 'object', properties: { dialogue: { type: 'string' }, imagePrompt: { type: 'string' }, videoPrompt: { type: 'string' }, refs: { type: 'array', items: { type: 'string' } } } } }, note: { type: 'string' } }, required: ['projectId', 'edits'] } },
];

const summarizeCut = (c, i, refIds) => ({
  index: i + 1, id: c.id, label: c.label, duration: c.duration, dialogue: c.dialogue, imagePrompt: c.imagePrompt, videoPrompt: c.videoPrompt,
  refs: c.refs, missingRefs: c.refs.filter((r) => !refIds.has(r)),
  image: { versions: c.image.versions.length, status: c.status.image }, video: { versions: c.video.versions.length, status: c.status.video },
});

async function callTool(name, a = {}) {
  switch (name) {
    case 'list_projects': return store.listProjects();
    case 'get_project': {
      const pr = await store.getProject(a.projectId);
      if (!pr) throw new Error('프로젝트를 찾을 수 없습니다');
      const refIds = new Set((await store.getLibrary()).refs.map((r) => r.id));
      return { id: pr.id, title: pr.title, plot: pr.plot, script: pr.script, totalSeconds: pr.cuts.reduce((s, c) => s + c.duration, 0), cuts: pr.cuts.map((c, i) => summarizeCut(c, i, refIds)) };
    }
    case 'list_references': return (await store.getLibrary()).refs.map(({ id, type, name, description, prompt, file }) => ({ id, type, name, description, prompt, hasImage: !!file }));
    case 'submit_project': {
      const { projectId, note, ...project } = a; // title/plot/script/references/cuts
      const it = await pp.addProposal('import', { projectId, project }, note);
      return { requestId: it.id, status: 'pending', message: '앱의 Claude 요청 탭에서 검토 후 적용하면 반영됩니다.', cuts: it.payload.project.cuts.length };
    }
    case 'propose_reorder': {
      const it = await pp.addProposal('reorder', a, a.note);
      return { requestId: it.id, status: 'pending', newOrder: it.payload.order, durations: it.payload.durations };
    }
    case 'request_generation': {
      const it = await pp.addProposal('generate', a, a.note);
      return { requestId: it.id, status: 'pending', message: '사용자가 앱에서 비용 확인 후 승인하면 생성됩니다.', cuts: it.payload.cutIds.length };
    }
    case 'propose_cut_edits': {
      const it = await pp.addProposal('edit', a, a.note);
      return { requestId: it.id, status: 'pending', editedCuts: Object.keys(it.payload.edits).length };
    }
    default: throw new Error('알 수 없는 도구: ' + name);
  }
}

async function handleMessage(m) {
  const { id, method, params } = m;
  const isNote = id === undefined;
  const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, message) => (isNote ? null : { jsonrpc: '2.0', id, error: { code, message } });
  try {
    if (method === 'initialize') return ok({ protocolVersion: params?.protocolVersion || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    if (method === 'ping') return ok({});
    if (method?.startsWith('notifications/')) return null;
    if (method === 'tools/list') return ok({ tools: TOOLS });
    if (method === 'tools/call') {
      try {
        const r = await callTool(params?.name, params?.arguments);
        return ok({ content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] });
      } catch (e) { return ok({ isError: true, content: [{ type: 'text', text: e.message }] }); }
    }
    return fail(-32601, 'Method not found');
  } catch (e) { return fail(-32603, e.message); }
}

export const mcpStatus = { lastAt: null, client: '' };
export async function handleMcpHttp(req, res, body) {
  if (req.method === 'POST') { mcpStatus.lastAt = new Date().toISOString(); const ci = (Array.isArray(body) ? body[0] : body)?.params?.clientInfo?.name; if (ci) mcpStatus.client = String(ci).slice(0, 60); }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  const msgs = Array.isArray(body) ? body : [body];
  const out = (await Promise.all(msgs.map((m) => (m && typeof m === 'object' ? handleMessage(m) : null)))).filter(Boolean);
  if (!out.length) { res.writeHead(202).end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(Array.isArray(body) ? out : out[0]));
}

export function tokenOk(given, expected) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(String(expected || ''));
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}

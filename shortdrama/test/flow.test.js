import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.SHORTDRAMA_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-test-'));
process.env.OPENAI_API_KEY = ''; process.env.FAL_KEY = '';
const { createApp } = await import('../src/server.js');
const jobs = await import('../src/jobs.js');
const store = await import('../src/store.js');

let app, M, C, token;
const api = async (method, url, body, base = M) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.status), { status: r.status });
  return j;
};
const mcp = (base, p, method, params, id = 1) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
const tool = async (name, args) => { token = (await api('GET', '/api/connector')).remotePathTemplate.split('/')[2]; const r = await (await mcp(C, `/mcp/${token}`, 'tools/call', { name, arguments: args })).json(); return r.result; };
async function waitIdle(pid, kind, ms = 20000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const p = await api('GET', `/api/projects/${pid}`);
    if (p.cuts.every((c) => !['queued', 'running'].includes(c.status[kind]))) return p;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout');
}

before(async () => {
  app = createApp(); await app.listen(0, 0);
  M = `http://127.0.0.1:${app.ports.main}`; C = `http://127.0.0.1:${app.ports.connector}`;
  await api('PUT', '/api/settings', { provider: 'mock', concurrency: 3 });
  token = (await api('GET', '/api/connector')).remotePathTemplate.split('/')[2];
});
after(() => app.close());

let pid;
const shots = (n) => ({ title: '테스트', plot: 'p', cuts: Array.from({ length: n }, (_, i) => ({ id: `S${i + 1}`, duration: 4 + (i % 2), dialogue: `대사${i + 1}`, image_prompt: `장면 ${i + 1}`, video_prompt: '천천히 줌인', refs: i % 2 ? 'c1, B1' : ['c1'] })) });

test('JSON 가져오기: snake_case·문자열 refs 정규화', async () => {
  const { projectId } = await api('POST', '/api/import', { json: shots(8) });
  pid = projectId;
  const p = await api('GET', `/api/projects/${pid}`);
  assert.equal(p.cuts.length, 8);
  assert.deepEqual(p.cuts[1].refs, ['C1', 'B1']);
  assert.equal(p.cuts[0].imagePrompt, '장면 1');
});

test('유료 생성은 confirm 없이는 실행되지 않고, plan은 비용·건너뛸 컷을 알려준다', async () => {
  const p = await api('GET', `/api/projects/${pid}`);
  const ids = p.cuts.map((c) => c.id);
  await assert.rejects(api('POST', `/api/projects/${pid}/generate`, { cutIds: ids, kind: 'image' }), /confirm/);
  const pl = await api('POST', `/api/projects/${pid}/generate/plan`, { cutIds: ids, kind: 'video', resolution: '480p' });
  assert.equal(pl.items.length, 0); assert.equal(pl.skipped.length, 8); // 이미지가 아직 없음
  const pi = await api('POST', `/api/projects/${pid}/generate/plan`, { cutIds: ids, kind: 'image' });
  assert.equal(pi.items.length, 8); assert.ok(pi.estimatedCost > 0);
});

test('8개 컷 동시 이미지 생성: 한도(3) 준수, 실패 컷만 재실행', async () => {
  let p = await api('GET', `/api/projects/${pid}`);
  await api('PUT', `/api/projects/${pid}/cuts/${p.cuts[2].id}`, { imagePrompt: 'FAIL 장면' });
  await api('POST', `/api/projects/${pid}/generate`, { cutIds: p.cuts.map((c) => c.id), kind: 'image', confirm: true });
  p = await waitIdle(pid, 'image');
  assert.ok(jobs.stats.maxRunning <= 3 && jobs.stats.maxRunning >= 2, 'maxRunning=' + jobs.stats.maxRunning);
  assert.deepEqual(p.cuts.map((c) => c.status.image), ['done', 'done', 'failed', 'done', 'done', 'done', 'done', 'done']);
  assert.match(p.cuts[2].status.error.image, /mock/);
  // 수정 후 실패 컷만 재실행
  await api('PUT', `/api/projects/${pid}/cuts/${p.cuts[2].id}`, { imagePrompt: '고친 장면' });
  const failed = p.cuts.filter((c) => c.status.image === 'failed').map((c) => c.id);
  await api('POST', `/api/projects/${pid}/generate`, { cutIds: failed, kind: 'image', confirm: true });
  p = await waitIdle(pid, 'image');
  assert.ok(p.cuts.every((c) => c.status.image === 'done'));
  assert.equal(p.cuts[0].image.versions.length, 1); // 성공했던 컷은 다시 생성되지 않음
});

test('영상 생성 + 재생성 시 이전 버전 보존, 버전 선택', async () => {
  let p = await api('GET', `/api/projects/${pid}`);
  const ids = p.cuts.map((c) => c.id);
  await api('POST', `/api/projects/${pid}/generate`, { cutIds: ids, kind: 'video', resolution: '480p', confirm: true });
  p = await waitIdle(pid, 'video');
  assert.ok(p.cuts.every((c) => c.video.selected));
  const first = p.cuts[0].video.selected;
  await api('POST', `/api/projects/${pid}/generate`, { cutIds: [ids[0]], kind: 'video', resolution: '480p', confirm: true });
  p = await waitIdle(pid, 'video');
  assert.equal(p.cuts[0].video.versions.length, 2);
  assert.notEqual(p.cuts[0].video.selected, first);
  p = await api('POST', `/api/projects/${pid}/cuts/${ids[0]}/select`, { kind: 'video', versionId: first });
  assert.equal(p.cuts[0].video.selected, first);
});

test('Claude 연결: 인증, 범위 제한, 순서·길이 변경 적용 시 이미지·영상·버전 유지', async () => {
  // 인증 실패
  assert.equal((await mcp(C, '/mcp/deadbeef', 'tools/list')).status, 401);
  assert.equal((await fetch(C + '/api/state')).status, 404); // 커넥터 포트로는 UI/API 접근 불가
  assert.equal((await fetch(C + '/api/settings')).status, 404);
  assert.equal((await fetch(C + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status, 200);
  const list = (await (await mcp(C, `/mcp/${token}`, 'tools/list')).json()).result.tools.map((t) => t.name);
  assert.ok(!list.some((n) => /generate|key|delete/i.test(n)), list.join());
  // 읽기
  const proj = JSON.parse((await tool('get_project', { projectId: pid })).content[0].text);
  assert.equal(proj.cuts.length, 8);
  const before = await api('GET', `/api/projects/${pid}`);
  const ids = proj.cuts.map((c) => c.id);
  const newOrder = [ids[7], ids[0], ids[1], ids[2]]; // 일부만 언급 → 나머지는 뒤에 유지
  const r = await tool('propose_reorder', { projectId: pid, order: newOrder, durations: { [ids[0]]: 9 }, note: '훅 앞당기기' });
  const { requestId } = JSON.parse(r.content[0].text);
  assert.equal((await api('GET', `/api/projects/${pid}`)).cuts[0].id, ids[0]); // 적용 전엔 그대로
  // 잘못된 id → 오류
  assert.equal((await tool('propose_reorder', { projectId: pid, order: ['nope'] })).isError, true);
  await api('POST', `/api/inbox/${requestId}/apply`, {});
  const after = await api('GET', `/api/projects/${pid}`);
  assert.deepEqual(after.cuts.map((c) => c.id), [ids[7], ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[6]]);
  assert.equal(after.cuts[1].duration, 9);
  const b = before.cuts.find((c) => c.id === ids[0]), a = after.cuts.find((c) => c.id === ids[0]);
  assert.deepEqual(a.image, b.image); assert.deepEqual(a.video, b.video); assert.equal(a.video.versions.length, 2);
  await assert.rejects(api('POST', `/api/inbox/${requestId}/apply`, {}), /이미 처리/);
});

test('submit_project → 요청함 → 새 프로젝트, 토큰 교체 시 이전 URL 무효', async () => {
  const r = await tool('submit_project', { title: 'Claude가 보낸 작품', cuts: [{ imagePrompt: 'a', duration: 6, refs: ['c2'] }, { imagePrompt: 'b' }] });
  const { requestId } = JSON.parse(r.content[0].text);
  const res = await api('POST', `/api/inbox/${requestId}/apply`, {});
  const np = await api('GET', `/api/projects/${res.projectId}`);
  assert.equal(np.title, 'Claude가 보낸 작품'); assert.deepEqual(np.cuts[0].refs, ['C2']);
  await api('POST', '/api/connector/rotate', {});
  assert.equal((await mcp(C, `/mcp/${token}`, 'tools/list')).status, 401);
});

test('API 키는 설정 응답에 노출되지 않고, 다른 호스트/출처는 차단', async () => {
  await api('PUT', '/api/settings', { openaiKey: 'sk-secret-123', falKey: 'fal-secret' });
  const txt = JSON.stringify(await api('GET', '/api/state')) + JSON.stringify(await api('GET', '/api/connector'));
  assert.ok(!txt.includes('sk-secret') && !txt.includes('fal-secret'));
  assert.equal((await fetch(M + '/api/state', { headers: { Host: 'evil.example' } })).status, 200); // fetch는 Host 덮어쓰기 불가 → 아래에서 raw 확인
  const http = await import('node:http');
  const code = await new Promise((res) => http.get({ host: '127.0.0.1', port: app.ports.main, path: '/api/state', headers: { Host: 'evil.example' } }, (r) => res(r.statusCode)));
  assert.equal(code, 403);
  const r2 = await fetch(M + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, body: '{}' });
  assert.equal(r2.status, 403);
  await api('POST', '/api/clear-key', { key: 'openaiKey' }); await api('POST', '/api/clear-key', { key: 'falKey' });
});

test('내보내기: 키 없이 9:16 MP4, 컷 길이 적용, 원본 오디오+배경음악 믹스', async () => {
  const p0 = await api('GET', `/api/projects/${pid}`);
  const wav = path.join(process.env.SHORTDRAMA_DATA, 'bgm.wav');
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=5', wav], { stdio: 'ignore' });
  const up = await fetch(`${M}/api/projects/${pid}/music`, { method: 'POST', headers: { 'X-Filename': encodeURIComponent('bgm.wav') }, body: fs.readFileSync(wav) });
  assert.equal(up.status, 200);
  const e = await api('POST', `/api/projects/${pid}/export`, { quality: 'draft' });
  const total = p0.cuts.reduce((s, c) => s + c.duration, 0);
  const abs = path.join(process.env.SHORTDRAMA_DATA, e.file);
  const pr = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', abs]).toString());
  const v = pr.streams.find((s) => s.codec_type === 'video');
  assert.equal(v.width / v.height, 540 / 960);
  assert.ok(pr.streams.some((s) => s.codec_type === 'audio'));
  assert.ok(Math.abs(Number(pr.format.duration) - total) < 0.6, `${pr.format.duration} vs ${total}`);
  assert.equal(e.warnings.length, 0);
});

test('영상이 없는 컷은 정지 이미지로 대체되고 경고가 남는다', async () => {
  const { projectId } = await api('POST', '/api/import', { json: shots(2) });
  const p = await api('GET', `/api/projects/${projectId}`);
  await api('POST', `/api/projects/${projectId}/generate`, { cutIds: [p.cuts[0].id], kind: 'image', confirm: true });
  await waitIdle(projectId, 'image');
  const e = await api('POST', `/api/projects/${projectId}/export`, { quality: 'draft' });
  assert.equal(e.cuts, 1); assert.equal(e.warnings.length, 2);
});

test('Claude 생성 요청은 승인 전에는 비용이 발생하지 않고, 승인하면 실행된다', async () => {
  const { projectId } = await api('POST', '/api/import', { json: shots(3) });
  const p = await api('GET', `/api/projects/${projectId}`);
  const r = JSON.parse((await tool('request_generation', { projectId, kind: 'image', cuts: ['S1', p.cuts[1].id], note: '초안' })).content[0].text);
  await new Promise((x) => setTimeout(x, 300));
  let q = await api('GET', `/api/projects/${projectId}`);
  assert.ok(q.cuts.every((c) => c.status.image === 'idle' && c.image.versions.length === 0), '승인 전 생성 금지');
  const inbox = await api('GET', '/api/inbox');
  assert.ok(inbox.find((i) => i.id === r.requestId).plan.estimatedCost > 0);
  assert.equal((await tool('request_generation', { projectId, kind: 'video', cuts: ['nope'] })).isError, true);
  await api('POST', `/api/inbox/${r.requestId}/apply`, {});
  q = await waitIdle(projectId, 'image');
  assert.deepEqual(q.cuts.map((c) => c.status.image), ['done', 'done', 'idle']);
  // 영상 요청: 이미지가 없는 3번째 컷만 있으면 승인 시 거절(과금 없음)
  const r2 = JSON.parse((await tool('request_generation', { projectId, kind: 'video', cuts: [q.cuts[2].id] })).content[0].text);
  await assert.rejects(api('POST', `/api/inbox/${r2.requestId}/apply`, {}), /실행할 수 있는 컷이 없습니다/);
});

test('references 등록 → 이미지 없는 카드 → 생성 결과는 확인 필요 후보 → 사용 확정', async () => {
  const r = JSON.parse((await tool('submit_project', { title: '카드 시험', aspect: '16:9', references: [{ id: 'c9', type: 'character', name: '시험 인물', prompt: 'sheet' }, { id: 'B9', type: 'background', name: '로비', prompt: 'lobby' }], cuts: [{ imagePrompt: 'x', refs: ['C9'] }] })).content[0].text);
  const res = await api('POST', `/api/inbox/${r.requestId}/apply`, {});
  assert.equal((await api('GET', `/api/projects/${res.projectId}`)).aspect, '16:9');
  let l = (await api('GET', '/api/state')).library.refs.find((x) => x.id === 'C9');
  assert.equal(l.file, null);
  await assert.rejects(api('POST', '/api/library/generate', { ids: ['C9'] }), /confirm/);
  const pl = await api('POST', '/api/library/generate/plan', { ids: ['C9', 'B9', 'ZZ'] });
  assert.equal(pl.items.length, 2); assert.equal(pl.skipped.length, 1);
  await api('POST', '/api/library/generate', { ids: ['C9', 'B9'], confirm: true });
  for (let i = 0; i < 100; i++) { l = (await api('GET', '/api/state')).library.refs.find((x) => x.id === 'C9'); if (l.status === 'done') break; await new Promise((x) => setTimeout(x, 100)); }
  assert.ok(l.pendingFile && !l.file, '생성 결과는 후보로만 존재');
  await api('POST', '/api/library/C9/use', {});
  l = (await api('GET', '/api/state')).library.refs.find((x) => x.id === 'C9');
  assert.ok(l.file && !l.pendingFile);
  // 롱폼 내보내기는 가로 출력
  const p = await api('GET', `/api/projects/${res.projectId}`);
  await api('POST', `/api/projects/${res.projectId}/generate`, { cutIds: [p.cuts[0].id], kind: 'image', confirm: true });
  await waitIdle(res.projectId, 'image');
  const e = await api('POST', `/api/projects/${res.projectId}/export`, { quality: 'draft' });
  const v = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'json', path.join(process.env.SHORTDRAMA_DATA, e.file)]).toString()).streams[0];
  assert.deepEqual([v.width, v.height], [960, 540]);
});

test('화면비 일반화: 1:1, 4:5, 21:9, 직접 입력 비율로 내보내기, 잘못된 값 거부', async () => {
  const { projectId } = await api('POST', '/api/import', { json: shots(2) });
  const p = await api('GET', `/api/projects/${projectId}`);
  await api('POST', `/api/projects/${projectId}/generate`, { cutIds: p.cuts.map((c) => c.id), kind: 'image', confirm: true });
  await waitIdle(projectId, 'image');
  const dims = async (q) => { const e = await api('POST', `/api/projects/${projectId}/export`, { quality: q }); const v = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'json', path.join(process.env.SHORTDRAMA_DATA, e.file)]).toString()).streams[0]; return [v.width, v.height]; };
  for (const [asp, want] of [['1:1', [540, 540]], ['4:5', [540, 676]], ['21:9', [1260, 540]], ['2:3', [540, 810]], ['16:9', [960, 540]]]) {
    await api('PUT', `/api/projects/${projectId}`, { aspect: asp });
    assert.deepEqual(await dims('draft'), want, asp);
  }
  await api('PUT', `/api/projects/${projectId}`, { aspect: '9:16' });
  assert.deepEqual(await dims('720'), [720, 1280]);
  await assert.rejects(api('PUT', `/api/projects/${projectId}`, { aspect: 'abc' }), /화면비/);
  await assert.rejects(api('PUT', `/api/projects/${projectId}`, { aspect: '50:1' }), /화면비/);
  const { videoAspect, imageSize } = await import('../src/aspect.js');
  assert.equal(videoAspect('4:5'), '3:4'); assert.equal(videoAspect('2.35:1'), '21:9'); assert.equal(imageSize('4:5'), '1024x1536'); assert.equal(imageSize('1:1'), '1024x1024'); assert.equal(imageSize('21:9'), '1536x1024');
  const np = await api('POST', '/api/projects', { title: 'sq', aspect: '1:1' });
  assert.equal(np.aspect, '1:1');
});

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS = { idle: '대기 전', queued: '대기', running: '생성 중', done: '완료', failed: '실패' };
const S = { tab: 'work', state: null, project: null, sel: new Set(), cutId: null, kind: 'video', res: '480p' };

async function api(method, url, body, raw) {
  const opt = { method, headers: {} };
  if (raw) { opt.body = raw.data; opt.headers['X-Filename'] = encodeURIComponent(raw.name); }
  else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(url, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || '오류 ' + r.status);
  return j;
}
function toast(msg, err) { const t = $('#toast'); t.textContent = msg; t.className = err ? 'err' : ''; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), err ? 6000 : 2500); }
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };
const money = (n) => '$' + n.toFixed(2);
const url = (f) => '/files/' + f.split('/').map(encodeURIComponent).join('/');

async function loadState() { S.state = await api('GET', '/api/state'); renderHeader(); }
async function loadProject(id = S.project?.id) {
  if (!id) { S.project = null; return; }
  try { S.project = await api('GET', '/api/projects/' + id); } catch { S.project = null; }
  if (S.project && !S.project.cuts.some((c) => c.id === S.cutId)) S.cutId = S.project.cuts[0]?.id ?? null;
}
function renderHeader() {
  const sel = $('#projectSel');
  sel.innerHTML = S.state.projects.map((p) => `<option value="${p.id}" ${p.id === S.project?.id ? 'selected' : ''}>${esc(p.title)} (${p.cuts}컷)</option>`).join('') || '<option>프로젝트 없음</option>';
  const b = $('#inboxBadge'); b.hidden = !S.state.inbox; b.textContent = S.state.inbox;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === S.tab));
}
const cur = () => S.project?.cuts.find((c) => c.id === S.cutId);
const sv = (c, kind) => c?.[kind].versions.find((v) => v.id === c[kind].selected);
const refMap = () => Object.fromEntries(S.state.library.refs.map((r) => [r.id, r]));

// ================= 작업 화면 =================
function renderWork() {
  const p = S.project;
  if (!p) return ($('#view').innerHTML = `<div class="page"><div class="card"><h3>프로젝트가 없습니다</h3><p class="mut">＋ 새 프로젝트를 만들거나, 'Claude 요청' 탭에서 JSON을 가져오거나 Claude가 보낸 요청을 적용하세요.</p></div></div>`);
  const refs = refMap();
  $('#view').innerHTML = `<div class="work">
  <section class="left">
    <div class="tools">
      <label style="margin:0"><input type="checkbox" id="selAll" ${S.sel.size === p.cuts.length && p.cuts.length ? 'checked' : ''}> 전체</label>
      <button data-gen="image">선택 이미지 생성</button><button data-gen="video">선택 영상 생성</button>
      <button id="retryFailed">실패만 재실행</button><button id="cancelQ">대기 취소</button><button id="addCut">＋ 컷</button>
    </div>
    ${p.cuts.map((c, i) => cutRow(c, i, refs)).join('') || '<p class="mut" style="padding:12px">컷이 없습니다</p>'}
  </section>
  <section class="center" id="center"></section>
  <section class="right" id="right"></section></div>`;
  renderCenter(); renderRight();
  const v = $('#view');
  $('#selAll').onchange = (e) => { S.sel = new Set(e.target.checked ? p.cuts.map((c) => c.id) : []); renderWork(); };
  v.querySelectorAll('[data-gen]').forEach((b) => (b.onclick = guard(() => confirmGenerate([...S.sel], b.dataset.gen))));
  $('#retryFailed').onclick = guard(async () => {
    const kind = S.kind; const ids = p.cuts.filter((c) => c.status[kind] === 'failed').map((c) => c.id);
    if (!ids.length) return toast(`실패한 ${kind === 'image' ? '이미지' : '영상'} 컷이 없습니다`);
    await confirmGenerate(ids, kind);
  });
  $('#cancelQ').onclick = guard(async () => { const r = await api('POST', `/api/projects/${p.id}/cancel`, {}); toast(`${r.cancelled}개 대기 작업을 취소했습니다`); });
  $('#addCut').onclick = guard(async () => { await api('POST', `/api/projects/${p.id}/cuts`, {}); await refresh(); });
  v.querySelectorAll('.cut').forEach((el) => {
    el.onclick = (e) => { if (e.target.closest('input,button')) return; S.cutId = el.dataset.id; renderWork(); };
    $('input[type=checkbox]', el).onchange = (e) => { e.target.checked ? S.sel.add(el.dataset.id) : S.sel.delete(el.dataset.id); };
  });
  v.querySelectorAll('[data-mv]').forEach((b) => (b.onclick = guard(async () => { await api('POST', `/api/projects/${p.id}/move`, { cutId: b.closest('.cut').dataset.id, dir: Number(b.dataset.mv) }); await refresh(); })));
}
function cutRow(c, i, refs) {
  const img = sv(c, 'image');
  const miss = c.refs.filter((r) => !refs[r]);
  return `<div class="cut ${c.id === S.cutId ? 'sel' : ''}" data-id="${c.id}">
    <input type="checkbox" ${S.sel.has(c.id) ? 'checked' : ''}>
    ${img ? `<img class="th" src="${url(img.file)}" loading="lazy">` : '<div class="th empty">없음</div>'}
    <div><b>${i + 1}</b> <small>${c.duration}s · ${esc(c.label)}</small>
      <div class="dlg">${esc(c.dialogue) || '<small>대사 없음</small>'}</div>
      <span class="chip ${c.status.image}" title="${esc(c.status.error.image)}">이미지 ${STATUS[c.status.image]}</span><span class="chip ${c.status.video}" title="${esc(c.status.error.video)}">영상 ${STATUS[c.status.video]}</span>
      ${miss.length ? `<span class="chip miss" title="라이브러리에 없는 레퍼런스">없는 ref ${esc(miss.join(','))}</span>` : ''}</div>
    <div class="mv"><button data-mv="-1">▲</button><button data-mv="1">▼</button></div></div>`;
}

function renderCenter() {
  const p = S.project, c = cur(), el = $('#center');
  if (!c) return (el.innerHTML = '<p class="mut">컷을 선택하세요</p>');
  const v = sv(c, S.kind), iv = sv(c, 'image'), vv = sv(c, 'video');
  const show = S.kind === 'video' ? vv : iv;
  el.innerHTML = `<div class="seg"><button data-k="image" class="${S.kind === 'image' ? 'on' : ''}">이미지</button><button data-k="video" class="${S.kind === 'video' ? 'on' : ''}">영상</button></div>
    <div class="stage" id="stage">${show ? (S.kind === 'video' ? `<video src="${url(show.file)}" controls loop playsinline></video>` : `<img src="${url(show.file)}">`) : (S.kind === 'video' && iv ? `<img src="${url(iv.file)}" style="opacity:.5">` : '아직 없습니다')}</div>
    <div class="row"><button id="playAll">▶ 전체 순서 미리보기</button>
      <label class="btn" style="margin:0"><input type="file" id="replace" hidden accept="${S.kind === 'image' ? 'image/*' : 'video/*'}"><button type="button" onclick="this.previousElementSibling.click()">파일 교체/추가</button></label></div>
    <div class="mut">${S.kind === 'image' ? '이미지' : '영상'} 버전 ${c[S.kind].versions.length}개 — 클릭하면 선택되고 미리보기·내보내기에 반영됩니다</div>
    <div class="vers">${c[S.kind].versions.map((x, i) => `<div class="ver ${x.id === c[S.kind].selected ? 'sel' : ''}" data-v="${x.id}" title="${esc(new Date(x.createdAt).toLocaleString())} · ${x.source}${x.resolution ? ' · ' + x.resolution : ''}">${S.kind === 'image' ? `<img src="${url(x.file)}">` : `<video src="${url(x.file)}#t=0.1" muted preload="metadata"></video>`}<i>v${i + 1}${x.source === 'upload' ? '↑' : ''}</i></div>`).join('') || '<span class="mut">버전 없음</span>'}</div>
    ${c.status.error[S.kind] ? `<div class="err">실패: ${esc(c.status.error[S.kind])}</div>` : ''}`;
  el.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => { S.kind = b.dataset.k; renderCenter(); }));
  el.querySelectorAll('.ver').forEach((b) => (b.onclick = guard(async () => { S.project = await api('POST', `/api/projects/${p.id}/cuts/${c.id}/select`, { kind: S.kind, versionId: b.dataset.v }); renderWork(); })));
  $('#replace').onchange = guard(async (e) => {
    const f = e.target.files[0]; if (!f) return;
    S.project = await api('POST', `/api/projects/${p.id}/cuts/${c.id}/upload?kind=${S.kind}`, undefined, { data: f, name: f.name }); toast('새 버전으로 추가했습니다 (이전 버전 보존)'); renderWork();
  });
  $('#playAll').onclick = playAll;
}

function playAll() {
  const p = S.project, stage = $('#stage'); let i = 0, timer;
  const next = () => {
    clearTimeout(timer);
    if (i >= p.cuts.length) return (stage.innerHTML = '끝');
    const c = p.cuts[i++], vv = sv(c, 'video'), iv = sv(c, 'image');
    S.cutId = c.id; document.querySelectorAll('.cut').forEach((e) => e.classList.toggle('sel', e.dataset.id === c.id));
    if (vv) { stage.innerHTML = `<video src="${url(vv.file)}" autoplay playsinline></video>`; timer = setTimeout(next, c.duration * 1000); }
    else if (iv) { stage.innerHTML = `<img src="${url(iv.file)}">`; timer = setTimeout(next, c.duration * 1000); }
    else { stage.innerHTML = `컷 ${c.label}: 없음`; timer = setTimeout(next, 800); }
  };
  next();
}

function renderRight() {
  const p = S.project, c = cur(), el = $('#right'); if (!c) return (el.innerHTML = '');
  const lib = S.state.library.refs;
  el.innerHTML = `<h3 style="margin:0">컷 ${esc(c.label)} 설정</h3>
    <label>길이(초) — 타임라인/내보내기 기준</label><input type="number" id="f_duration" min="1" max="60" step="0.5" value="${c.duration}">
    <label>대사</label><textarea id="f_dialogue">${esc(c.dialogue)}</textarea>
    <label>이미지 프롬프트</label><textarea id="f_imagePrompt" style="min-height:110px">${esc(c.imagePrompt)}</textarea>
    <label>영상 프롬프트 (움직임·카메라)</label><textarea id="f_videoPrompt">${esc(c.videoPrompt)}</textarea>
    <label>레퍼런스 (클릭해서 연결/해제)</label>
    <div>${lib.map((r) => `<span class="chip ref" data-ref="${r.id}" style="cursor:pointer;${c.refs.includes(r.id) ? 'background:var(--ac);color:#fff' : ''}">${r.id} ${esc(r.name)}</span>`).join('') || '<span class="mut">레퍼런스 탭에서 먼저 등록하세요</span>'}
    ${c.refs.filter((r) => !lib.some((l) => l.id === r)).map((r) => `<span class="chip miss">${esc(r)} (없음)</span>`).join('')}</div>
    <label>영상 해상도</label><select id="f_res"><option value="480p">480p (초안·저렴)</option><option value="720p">720p</option><option value="1080p">1080p</option></select>
    <div class="row" style="margin-top:12px"><button class="pri" data-one="image">이 컷 이미지 생성</button><button class="pri" data-one="video">이 컷 영상 생성</button></div>
    <div class="row" style="margin-top:8px"><button class="danger" id="delCut">컷 삭제</button><span class="mut">프롬프트·ref 수정은 자동 저장</span></div>`;
  $('#f_res').value = S.res; $('#f_res').onchange = (e) => (S.res = e.target.value);
  const save = guard(async () => {
    S.project = await api('PUT', `/api/projects/${p.id}/cuts/${c.id}`, { duration: $('#f_duration').value, dialogue: $('#f_dialogue').value, imagePrompt: $('#f_imagePrompt').value, videoPrompt: $('#f_videoPrompt').value });
    toast('저장됨'); renderWork();
  });
  ['duration', 'dialogue', 'imagePrompt', 'videoPrompt'].forEach((k) => ($('#f_' + k).onchange = save));
  el.querySelectorAll('[data-ref]').forEach((b) => (b.onclick = guard(async () => {
    const id = b.dataset.ref, refs = c.refs.includes(id) ? c.refs.filter((x) => x !== id) : [...c.refs, id];
    S.project = await api('PUT', `/api/projects/${p.id}/cuts/${c.id}`, { refs }); renderWork();
  })));
  el.querySelectorAll('[data-one]').forEach((b) => (b.onclick = guard(async () => {
    S.project = await api('PUT', `/api/projects/${p.id}/cuts/${c.id}`, { dialogue: $('#f_dialogue').value, imagePrompt: $('#f_imagePrompt').value, videoPrompt: $('#f_videoPrompt').value, duration: $('#f_duration').value });
    await confirmGenerate([c.id], b.dataset.one);
  })));
  $('#delCut').onclick = guard(async () => { if (confirm('이 컷과 생성된 버전 기록을 삭제할까요?')) { await api('DELETE', `/api/projects/${p.id}/cuts/${c.id}`); await refresh(); } });
}

// 유료 생성 전 확인: 실행 컷, 건너뛸 컷, 예상 비용
async function confirmGenerate(ids, kind) {
  if (!ids.length) return toast('컷을 먼저 선택하세요', true);
  const p = S.project;
  const pl = await api('POST', `/api/projects/${p.id}/generate/plan`, { cutIds: ids, kind, resolution: S.res });
  const lbl = (id) => p.cuts.findIndex((c) => c.id === id) + 1;
  const m = $('#modal');
  m.hidden = false;
  m.innerHTML = `<div class="box"><h3>${kind === 'image' ? '이미지' : `영상(${pl.resolution})`} 생성 확인</h3>
    ${pl.provider === 'mock' ? '<p class="warn">⚠ 시험(mock) 모드: 실제 API를 호출하지 않습니다</p>' : ''}
    <p><b>${pl.items.length}개</b> 컷 실행 · 동시 최대 ${pl.concurrency}개 · 예상 비용 <b>${money(pl.estimatedCost)}</b> <span class="mut">(설정의 추정 단가 기준)</span></p>
    <table>${pl.items.map((i) => `<tr><td>컷 ${lbl(i.cutId)}</td><td>${i.seconds ? i.seconds + '초' : ''}</td><td>${money(i.cost)}</td></tr>`).join('')}</table>
    ${pl.skipped.length ? `<p class="warn">건너뜀: ${pl.skipped.map((s) => `컷 ${lbl(s.cutId)}(${esc(s.reason)})`).join(', ')}</p>` : ''}
    <div class="row" style="margin-top:12px"><button class="pri" id="go" ${pl.items.length ? '' : 'disabled'}>실행</button><button id="no">취소</button></div></div>`;
  $('#no').onclick = () => (m.hidden = true);
  $('#go').onclick = guard(async () => { await api('POST', `/api/projects/${p.id}/generate`, { cutIds: ids, kind, resolution: S.res, confirm: true }); m.hidden = true; S.kind = kind; await refresh(); toast('생성을 시작했습니다'); });
}

// ================= 레퍼런스 =================
function renderLibrary() {
  const refs = S.state.library.refs;
  const group = (t, title) => `<div class="card"><h3>${title}</h3><div class="grid">${refs.filter((r) => r.type === t).map((r) => `<div class="ref">
    ${t === 'voice' ? `<audio controls src="${url(r.file)}" style="width:100%"></audio>` : `<img src="${url(r.file)}" loading="lazy">`}
    <div><span class="id">${esc(r.id)}</span> ${esc(r.name)}</div><button class="danger" data-del="${r.id}">삭제</button></div>`).join('') || '<span class="mut">없음</span>'}</div>
    <div class="row" style="margin-top:10px"><input type="text" placeholder="이름 (예: 주인공 민지)" id="n_${t}" style="max-width:240px"><input type="text" placeholder="ID(비우면 자동)" id="i_${t}" style="max-width:130px"><input type="file" id="u_${t}" accept="${t === 'voice' ? 'audio/*' : 'image/*'}"><button data-add="${t}">추가</button></div></div>`;
  $('#view').innerHTML = `<div class="page"><p class="mut">샷 리스트의 refs(예: C1, B2)가 이 ID와 자동으로 연결됩니다. 캐릭터 C·배경 B·목소리 V 접두어를 권장합니다.</p>
    ${group('character', '캐릭터 시트')}${group('background', '배경 시트')}${group('voice', '캐릭터 목소리 (저장만 가능 · 현재 Seedance는 목소리 파일을 입력받지 않음)')}</div>`;
  document.querySelectorAll('[data-add]').forEach((b) => (b.onclick = guard(async () => {
    const t = b.dataset.add, f = $('#u_' + t).files[0]; if (!f) return toast('파일을 고르세요', true);
    await api('POST', `/api/library?type=${t}&name=${encodeURIComponent($('#n_' + t).value)}&id=${encodeURIComponent($('#i_' + t).value)}`, undefined, { data: f, name: f.name });
    await refresh(); toast('추가됨');
  })));
  document.querySelectorAll('[data-del]').forEach((b) => (b.onclick = guard(async () => { if (confirm('삭제할까요?')) { await api('DELETE', '/api/library/' + b.dataset.del); await refresh(); } })));
}

// ================= Claude 요청 / JSON 가져오기 =================
const FORMAT = `{
  "title": "작품 제목", "plot": "플롯 요약", "script": "대본 전문",
  "cuts": [
    { "id": "S01", "duration": 5, "dialogue": "컷 대사",
      "imagePrompt": "이미지 프롬프트", "videoPrompt": "움직임·카메라 프롬프트",
      "refs": ["C1", "B1"] }
  ]
}`;
async function renderInbox() {
  const items = await api('GET', '/api/inbox');
  const name = (id) => S.state.projects.find((p) => p.id === id)?.title || id;
  const detail = (it) => {
    const d = it.payload;
    if (it.type === 'import') return `${d.projectId ? `<b>${esc(name(d.projectId))}</b>에 컷 추가` : `새 프로젝트 <b>${esc(d.project.title || '(제목 없음)')}</b>`} · ${d.project.cuts.length}컷`;
    if (it.type === 'edit') return `<b>${esc(name(d.projectId))}</b> 컷 ${Object.keys(d.edits).length}개 수정안`;
    const pr = S.project?.id === d.projectId ? S.project : null;
    const lab = (id) => pr?.cuts.find((c) => c.id === id)?.label ?? id;
    const old = (id) => (pr ? pr.cuts.find((c) => c.id === id)?.duration : '?');
    return `<b>${esc(name(d.projectId))}</b> 순서·길이 변경 (이미지·영상·버전 유지)<table><tr><th>새 순서</th><th>컷</th><th>길이</th></tr>${d.order.map((id, i) => `<tr><td>${i + 1}</td><td>${esc(lab(id))}</td><td>${d.durations[id] != null ? `${old(id)}s → <b>${d.durations[id]}s</b>` : (old(id) ?? '') + 's'}</td></tr>`).join('')}</table>`;
  };
  $('#view').innerHTML = `<div class="page">
    <div class="card"><h3>Claude가 보낸 요청</h3>${items.length ? items.map((it) => `<div class="card" style="background:var(--panel2)"><div class="row"><b>${{ import: '프로젝트 전달', reorder: '순서·길이 변경', edit: '컷 수정' }[it.type]}</b><span class="mut">${new Date(it.createdAt).toLocaleString()}</span><span class="chip ${it.status === 'applied' ? 'done' : it.status === 'rejected' ? 'failed' : 'queued'}">${{ pending: '검토 대기', applied: '적용됨', rejected: '거절됨' }[it.status]}</span></div>
      <div>${detail(it)}</div>${it.note ? `<p class="mut">메모: ${esc(it.note)}</p>` : ''}
      ${it.status === 'pending' ? `<div class="row"><button class="pri" data-apply="${it.id}">적용</button><button data-rej="${it.id}">거절</button></div>` : ''}</div>`).join('') : '<p class="mut">아직 요청이 없습니다. 설정·연결 탭에서 Claude를 연결하세요.</p>'}</div>
    <div class="card"><h3>JSON으로 직접 가져오기</h3><p class="mut">Claude 채팅에서 아래 형식의 JSON을 받아 붙여넣으면 새 프로젝트가 됩니다 (연결 없이도 사용 가능).</p>
      <textarea id="jsonIn" style="min-height:160px;font-family:monospace" placeholder='${esc(FORMAT)}'></textarea>
      <div class="row" style="margin-top:8px"><button class="pri" id="doImport">새 프로젝트로 가져오기</button><button id="doAppend" ${S.project ? '' : 'disabled'}>현재 프로젝트 끝에 추가</button><button id="copyFmt">형식 복사</button></div></div></div>`;
  document.querySelectorAll('[data-apply]').forEach((b) => (b.onclick = guard(async () => { const r = await api('POST', `/api/inbox/${b.dataset.apply}/apply`, {}); await loadState(); if (r.projectId) await loadProject(r.projectId); renderHeader(); toast('적용했습니다'); renderInbox(); })));
  document.querySelectorAll('[data-rej]').forEach((b) => (b.onclick = guard(async () => { await api('POST', `/api/inbox/${b.dataset.rej}/reject`, {}); await loadState(); renderInbox(); })));
  const imp = (append) => guard(async () => {
    let json; try { json = JSON.parse($('#jsonIn').value); } catch { throw new Error('JSON 형식 오류'); }
    const r = await api('POST', '/api/import', { json, projectId: append ? S.project.id : undefined });
    await loadState(); await loadProject(r.projectId); S.tab = 'work'; render(); toast('가져왔습니다');
  });
  $('#doImport').onclick = imp(false); $('#doAppend').onclick = imp(true);
  $('#copyFmt').onclick = () => navigator.clipboard.writeText(FORMAT).then(() => toast('복사됨'));
}

// ================= 내보내기 =================
function renderExport() {
  const p = S.project; if (!p) return ($('#view').innerHTML = '<div class="page">프로젝트를 선택하세요</div>');
  const total = p.cuts.reduce((s, c) => s + c.duration, 0);
  const noVideo = p.cuts.filter((c) => !c.video.selected);
  $('#view').innerHTML = `<div class="page"><div class="card"><h3>${esc(p.title)} — ${p.cuts.length}컷 · ${total}초</h3>
    <p>${noVideo.length ? `<span class="warn">영상 없는 컷: ${noVideo.map((c) => c.label).join(', ')} (이미지가 있으면 정지 이미지로 대체, 없으면 건너뜀)</span>` : '<span class="ok">모든 컷에 선택된 영상이 있습니다</span>'}</p>
    <p class="mut">타임라인 순서대로 배치하고 각 컷 길이에 맞춰 자릅니다(짧으면 마지막 프레임 유지). 생성 API 키는 필요 없습니다.</p></div>
    <div class="card"><h3>배경음악·오디오</h3>
      <div class="row">${p.music ? `<span>🎵 ${esc(p.music.name)}</span><audio controls src="${url(p.music.file)}"></audio><button class="danger" id="rmMusic">제거</button>` : '<span class="mut">음악 없음</span>'}<input type="file" id="musicIn" accept="audio/*"></div>
      <div class="row"><label style="margin:0">음악 볼륨 <input type="number" id="mv" min="0" max="2" step="0.05" value="${p.musicVolume}" style="width:90px"></label>
      <label style="margin:0">원본 컷 오디오 볼륨 <input type="number" id="ov" min="0" max="2" step="0.05" value="${p.origVolume}" style="width:90px"></label></div></div>
    <div class="card"><h3>출력</h3><div class="row"><select id="q">${Object.entries(S.state.presets).map(([k, v]) => `<option value="${k}">${v.label}${k === 'draft' ? ' (빠른 초안)' : ''}</option>`).join('')}</select><button class="pri" id="doExp">9:16 MP4 내보내기</button><span id="expSt" class="mut"></span></div>
      <table>${p.exports.map((e) => `<tr><td>${new Date(e.createdAt).toLocaleString()}</td><td>${esc(e.label)}</td><td>${e.seconds}s · ${e.cuts}컷</td><td><a href="${url(e.file)}" download style="color:var(--ac)">다운로드</a></td><td>${e.warnings.length ? `<span class="warn" title="${esc(e.warnings.join('\n'))}">경고 ${e.warnings.length}</span>` : ''}</td></tr>`).join('')}</table></div></div>`;
  const saveVol = guard(async () => { S.project = await api('PUT', '/api/projects/' + p.id, { musicVolume: $('#mv').value, origVolume: $('#ov').value }); toast('저장됨'); });
  $('#mv').onchange = saveVol; $('#ov').onchange = saveVol;
  $('#musicIn').onchange = guard(async (e) => { const f = e.target.files[0]; if (!f) return; S.project = await api('POST', `/api/projects/${p.id}/music`, undefined, { data: f, name: f.name }); renderExport(); });
  if ($('#rmMusic')) $('#rmMusic').onclick = guard(async () => { S.project = await api('DELETE', `/api/projects/${p.id}/music`); renderExport(); });
  $('#doExp').onclick = guard(async () => {
    $('#doExp').disabled = true; $('#expSt').textContent = '내보내는 중… (영상 길이에 따라 수십 초~수 분)';
    try { await api('POST', `/api/projects/${p.id}/export`, { quality: $('#q').value }); await loadProject(); toast('내보내기 완료'); } finally { renderExport(); }
  });
}

// ================= 설정·연결 =================
async function renderSettings() {
  const s = S.state.settings, c = await api('GET', '/api/connector');
  $('#view').innerHTML = `<div class="page">
  <div class="card"><h3>Claude 연결</h3>
    <p><b>① Claude Code / 같은 컴퓨터</b> (인증 없음, 이 컴퓨터에서만 열림)</p><pre>claude mcp add --transport http shortdrama ${esc(c.localUrl)}</pre>
    <p><b>② Claude Desktop (로컬 설정)</b> — <code>claude_desktop_config.json</code> 의 mcpServers 에 추가</p><pre>"shortdrama": { "command": "node", "args": ["&lt;이 폴더 경로&gt;/scripts/mcp-stdio.js"] }</pre>
    <p><b>③ Claude 웹/앱의 '커스텀 커넥터'</b> (원격 HTTPS)</p>
    <ol class="mut"><li>터널로 <code>${esc(c.tunnelTarget)}</code> 를 공개 HTTPS 주소로 연결 (예: <code>cloudflared tunnel --url ${esc(c.tunnelTarget)}</code>). 이 포트는 /mcp 외에는 아무것도 열지 않습니다.</li>
    <li>아래에 공개 주소를 저장하면 붙여넣을 URL이 만들어집니다.</li><li>Claude 설정 → 커넥터 → 커스텀 커넥터 추가에 그 URL을 붙여넣기.</li></ol>
    <div class="row"><input type="text" id="pubBase" placeholder="https://xxxx.trycloudflare.com" value="${esc(s.connector.publicBase)}" style="max-width:380px"><button id="savePub">저장</button><label style="margin:0"><input type="checkbox" id="connOn" ${s.connector.enabled ? 'checked' : ''}> 원격 커넥터 사용</label></div>
    ${c.remoteUrl ? `<p>붙여넣을 URL (비밀번호와 같으니 공유 금지):</p><pre id="remoteUrl">${esc(c.remoteUrl)}</pre><button id="copyUrl">복사</button>` : '<p class="mut">공개 주소를 저장하면 URL이 표시됩니다.</p>'}
    <button class="danger" id="rotate">토큰 재발급 (기존 URL 무효화)</button>
    <p class="mut">Claude에는 프로젝트 읽기와 "요청 보내기"만 열립니다. 생성 실행·API 키·파일 삭제는 불가하며, 요청은 앱에서 직접 적용해야 반영됩니다.</p></div>
  <div class="card"><h3>생성 설정</h3><div class="row">
    <label>모드 <select id="provider"><option value="real">실제 API</option><option value="mock">시험(mock, 비용 없음)</option></select></label>
    <label>동시 요청 한도 <input type="number" id="conc" min="1" max="20" value="${s.concurrency}" style="width:80px"></label>
    <label><input type="checkbox" id="aud" ${s.generateAudio ? 'checked' : ''}> 영상 오디오 생성</label></div>
    <label>OpenAI API 키 ${s.hasOpenaiKey ? '<span class="ok">저장됨</span>' : '<span class="warn">없음</span>'}</label><input type="password" id="ok" placeholder="${s.hasOpenaiKey ? '변경하려면 새 키 입력' : 'sk-...'}" autocomplete="off">
    <label>fal.ai API 키 ${s.hasFalKey ? '<span class="ok">저장됨</span>' : '<span class="warn">없음</span>'}</label><input type="password" id="fk" placeholder="${s.hasFalKey ? '변경하려면 새 키 입력' : 'fal 키'}" autocomplete="off">
    <div class="row"><label>이미지 모델 <input type="text" id="im" value="${esc(s.imageModel)}"></label><label>품질 <select id="iq">${['low', 'medium', 'high'].map((q) => `<option ${q === s.imageQuality ? 'selected' : ''}>${q}</option>`).join('')}</select></label></div>
    <label>영상 모델 엔드포인트 (fal)</label><input type="text" id="ve" value="${esc(s.videoEndpoint)}">
    <h4>예상 비용 추정 단가 (USD, 직접 확인해 수정)</h4><div class="row"><label>이미지 1장 <input type="number" step="0.001" id="pi" value="${s.prices.image}" style="width:90px"></label>
    ${['480p', '720p', '1080p'].map((r) => `<label>영상 ${r}/초 <input type="number" step="0.001" id="pv${r}" value="${s.prices.video[r]}" style="width:90px"></label>`).join('')}</div>
    <div class="row" style="margin-top:10px"><button class="pri" id="saveSet">저장</button></div></div></div>`;
  $('#provider').value = s.provider;
  const put = guard(async (body, msg = '저장됨') => { await api('PUT', '/api/settings', body); await loadState(); toast(msg); renderSettings(); });
  $('#savePub').onclick = () => put({ connector: { publicBase: $('#pubBase').value } });
  $('#connOn').onchange = (e) => put({ connector: { enabled: e.target.checked } });
  $('#rotate').onclick = guard(async () => { if (confirm('기존 커넥터 URL이 즉시 무효화됩니다. 재발급할까요?')) { await api('POST', '/api/connector/rotate', {}); toast('재발급됨'); renderSettings(); } });
  if ($('#copyUrl')) $('#copyUrl').onclick = () => navigator.clipboard.writeText($('#remoteUrl').textContent).then(() => toast('복사됨'));
  $('#saveSet').onclick = () => put({ provider: $('#provider').value, concurrency: Number($('#conc').value), generateAudio: $('#aud').checked, openaiKey: $('#ok').value, falKey: $('#fk').value, imageModel: $('#im').value, imageQuality: $('#iq').value, videoEndpoint: $('#ve').value,
    prices: { image: $('#pi').value, video: { '480p': $('#pv480p').value, '720p': $('#pv720p').value, '1080p': $('#pv1080p').value } } });
}

// ================= 공통 =================
function render() { renderHeader(); ({ work: renderWork, library: renderLibrary, inbox: renderInbox, export: renderExport, settings: renderSettings })[S.tab](); }
async function refresh() { await loadState(); await loadProject(); render(); }

document.querySelectorAll('#tabs button').forEach((b) => (b.onclick = () => { S.tab = b.dataset.tab; render(); }));
$('#projectSel').onchange = guard(async (e) => { S.sel.clear(); S.cutId = null; await loadProject(e.target.value); render(); });
$('#newProject').onclick = guard(async () => { const t = prompt('프로젝트 이름', '새 숏드라마'); if (!t) return; const p = await api('POST', '/api/projects', { title: t }); await loadState(); await loadProject(p.id); S.tab = 'work'; render(); });

// 서버 이벤트: 생성 진행 상태 실시간 반영 (입력 중이면 오른쪽 패널은 건드리지 않음)
let evT;
new EventSource('/api/events').onmessage = (m) => {
  clearTimeout(evT);
  evT = setTimeout(guard(async () => {
    const e = JSON.parse(m.data);
    await loadState();
    if (e.scope === 'project' && e.id === S.project?.id) await loadProject();
    if (S.tab === 'work' && S.project) {
      const typing = document.activeElement?.closest('.right');
      if (!typing) renderWork(); // 입력 중에는 덮어쓰지 않음 (change 시 저장되며 다시 그려짐)
    } else if (S.tab === 'inbox' && e.scope === 'inbox') renderInbox();
    else if (S.tab === 'export' && e.scope === 'project') {/* 내보내기 중 깜빡임 방지 */}
    else if (S.tab === 'library' && e.scope === 'library') renderLibrary();
  }), 150);
};
(async () => { await loadState(); await loadProject(S.state.projects[0]?.id); render(); })();

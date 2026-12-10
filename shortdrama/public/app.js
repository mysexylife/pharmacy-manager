const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS = { idle: '대기 전', queued: '대기', running: '생성 중', done: '완료', failed: '실패' };
const TYPE = { character: '인물', background: '배경', prop: '소품', voice: '목소리' };
const S = { tab: 'home', state: null, project: null, sel: new Set(), cutId: null, kind: 'video', res: '480p', q: '' };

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
const when = (t) => new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const modal = (html) => { const m = $('#modal'); m.hidden = false; m.innerHTML = `<div class="box">${html}</div>`; return m; };
const closeModal = () => ($('#modal').hidden = true);

async function loadState() { S.state = await api('GET', '/api/state'); renderHeader(); }
async function loadProject(id = S.project?.id) {
  if (!id) { S.project = null; return; }
  try { S.project = await api('GET', '/api/projects/' + id); } catch { S.project = null; }
  if (S.project && !S.project.cuts.some((c) => c.id === S.cutId)) S.cutId = S.project.cuts[0]?.id ?? null;
}
function renderHeader() {
  const sel = $('#projectSel');
  sel.innerHTML = S.state.projects.map((p) => `<option value="${p.id}" ${p.id === S.project?.id ? 'selected' : ''}>${esc(p.title)} (${p.cuts}컷)</option>`).join('') || '<option>작품 없음</option>';
  const b = $('#inboxBadge'); b.hidden = !S.state.inbox; b.textContent = S.state.inbox;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === S.tab));
  const p = S.project, busy = p ? p.cuts.reduce((n, c) => n + ['image', 'video'].filter((k) => ['queued', 'running'].includes(c.status[k])).length, 0) : 0;
  $('#status').innerHTML = `<span>작품: ${p ? esc(p.title) + ' (' + p.aspect + ')' : '없음'}</span><span>${S.state.settings.provider === 'mock' ? '⚠ 시험(mock) 모드' : '실제 API'}</span><span>동시 한도 ${S.state.settings.concurrency}</span><span>${busy ? `진행 중 ${busy}건` : '대기 중인 생성 없음'}</span>`;
}
const cur = () => S.project?.cuts.find((c) => c.id === S.cutId);
const sv = (c, kind) => c?.[kind].versions.find((v) => v.id === c[kind].selected);
const lib = () => S.state.library.refs;
const arCss = () => (S.project?.aspect || '9:16').replace(':', ' / ');
const arLabel = (a) => ({ '9:16': '세로 쇼츠', '16:9': '가로 롱폼', '1:1': '정사각', '4:5': '인스타 세로', '3:4': '3:4', '4:3': '4:3', '21:9': '시네마' }[a] || '직접 입력');

// ================= 홈 =================
function steps(p) {
  const n = p.cuts.length;
  const done = [n > 0, n > 0 && p.cuts.every((c) => c.videoPrompt.trim()), n > 0 && p.cuts.every((c) => c.image.selected), n > 0 && p.cuts.every((c) => c.video.selected), p.exports.length > 0];
  return { done, now: done.findIndex((d) => !d) };
}
function claudeGuide(p) {
  return `숏드라마 작품「${p?.title ?? '(작품 이름)'}」${p ? ` (projectId: ${p.id})` : ''}
1. shortdrama MCP의 get_project 로 이 작품의 현재 상태를 먼저 읽어 줘.
2. 대본을 함께 쓰자. 컷마다 길이(초)·대사를 정하고, 내가 정한 대사는 바꾸거나 컷을 임의로 나누거나 합치지 마.
3. 대본이 완성되면 먼저 나에게 보여 주고, 내가 확인하면 submit_project 한 번으로 보내 줘. references 에는 인물·배경 카드(id C1/B1…, 이미지 프롬프트 포함), cuts 에는 duration·dialogue·imagePrompt·videoPrompt·refs 를 넣어 줘.
4. 그 뒤 request_generation 으로 이미지/영상 생성을 요청해 줘. 유료 생성은 이 앱에서 내가 비용을 보고 승인할게.
5. 컷 순서·길이를 바꾸고 싶으면 먼저 get_project 로 읽은 뒤 propose_reorder 로 제안해 줘.`;
}
async function renderHome() {
  const p = S.project, c = await api('GET', '/api/connector');
  const others = S.state.projects.filter((x) => x.id !== p?.id);
  let next = '';
  if (p) {
    const { done, now } = steps(p), n = p.cuts.length;
    const noImgRefs = lib().filter((r) => r.type !== 'voice' && !r.file && r.prompt).length;
    const T = [
      ['대본을 가져오거나 Claude에서 보내 주세요', '이 작품에는 아직 컷이 없습니다. 이미 쓴 대본이 있으면 JSON으로 가져오고, 없다면 Claude와 함께 준비해 이 작품으로 보내게 하세요.', '<button class="pri" data-go="inbox">기존 대본(JSON) 가져오기</button><button data-scroll="#guide">Claude와 대본 준비하기</button>'],
      ['영상 프롬프트를 채우세요', `영상 프롬프트가 없는 컷이 ${p.cuts.filter((x) => !x.videoPrompt.trim()).length}개 있습니다.`, '<button class="pri" data-go="work">컷별 제작으로</button>'],
      ['이미지를 만드세요', noImgRefs ? `인물·배경 카드 ${noImgRefs}개에 아직 이미지가 없습니다. 먼저 시트를 만들면 컷 이미지의 얼굴·장소가 일관됩니다.` : `이미지가 없는 컷 ${p.cuts.filter((x) => !x.image.selected).length}개`, `${noImgRefs ? '<button class="pri" data-go="library">인물·배경 이미지 만들기</button>' : ''}<button class="${noImgRefs ? '' : 'pri'}" data-go="work">컷별 제작으로</button>`],
      ['영상을 만드세요', `영상이 없는 컷 ${p.cuts.filter((x) => !x.video.selected).length}개. 480p 초안으로 먼저 확인하는 것을 권장합니다.`, '<button class="pri" data-go="work">컷별 제작으로</button>'],
      ['내보내기', '모든 컷에 영상이 있습니다. 확정한 뒤 해상도를 골라 9:16 MP4로 내보내세요.', '<button class="pri" data-go="export">내보내기</button>'],
    ][Math.min(now < 0 ? 4 : now, 4)];
    next = `<div class="card"><h3>작품: ${esc(p.title)}</h3><span class="mut">${p.aspect} (${arLabel(p.aspect)}) · ${n}컷 · ${p.cuts.reduce((a, x) => a + x.duration, 0)}초</span>
      <div class="steps">${['대본', '영상 프롬프트', '이미지', '제작', '결과'].map((l, i) => `<span class="${done[i] ? 'done' : i === now ? 'now' : ''}">${done[i] ? '✓ ' : ''}${l}</span>`).join('')}</div>
      <div class="card" style="background:var(--panel2);margin:0"><small class="mut">다음 할 일</small><h3>${T[0]}</h3><p class="mut">${T[1]}</p><div class="row">${T[2]}</div></div></div>`;
  }
  const conn = c.lastCallAt ? `<span class="ok">연결 확인됨</span> <span class="mut">마지막 호출 ${when(c.lastCallAt)}${c.client ? ' · ' + esc(c.client) : ''}</span>` : '<span class="warn">아직 Claude가 호출한 기록이 없습니다</span>';
  $('#view').innerHTML = `<div class="page">
    <div class="card"><h3>Shortdrama Studio</h3><p class="mut">대본에서 컷 영상까지 — 대본은 직접 가져오거나 Claude와 함께 준비하세요.</p><div class="row"><button class="pri" id="newP">＋ 새 작품 시작하기</button><button data-go="inbox">기존 대본(JSON) 가져오기</button></div></div>
    ${next}
    <div class="card" id="guide"><h3>Claude와 대본 준비하기</h3><p>연결 상태 ${conn} <button id="refreshConn">상태 새로고침</button> <button data-go="settings">연결 방법</button></p>
      <p class="mut">Claude(웹·Desktop·Code)에서 shortdrama MCP를 연결한 뒤, 아래 지시문을 Claude에 보내세요. Claude는 읽기·요청만 할 수 있고 유료 생성은 이 앱에서 직접 승인합니다.</p>
      <pre id="guideTxt">${esc(claudeGuide(p))}</pre><button class="pri" id="copyGuide">지시문 복사</button></div>
    ${others.length ? `<div class="card"><h3>작품 목록</h3><table>${others.map((o) => `<tr><td>${esc(o.title)}</td><td>${o.cuts}컷</td><td><button data-open="${o.id}">열기</button></td></tr>`).join('')}</table></div>` : ''}</div>`;
  $('#newP').onclick = newProjectModal;
  $('#copyGuide').onclick = () => navigator.clipboard.writeText($('#guideTxt').textContent).then(() => toast('복사됨'));
  $('#refreshConn').onclick = () => renderHome();
  document.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => { S.tab = b.dataset.go; render(); }));
  document.querySelectorAll('[data-scroll]').forEach((b) => (b.onclick = () => $(b.dataset.scroll).scrollIntoView({ behavior: 'smooth' })));
  document.querySelectorAll('[data-open]').forEach((b) => (b.onclick = guard(async () => { S.sel.clear(); S.cutId = null; await loadProject(b.dataset.open); render(); })));
}
function newProjectModal() {
  const m = modal(`<h3>새 작품 시작하기</h3><label>작품 이름</label><input type="text" id="np_t" placeholder="예: 청소부 아줌마는 회장님이었다">
    <label>화면비</label><div class="row"><select id="np_a">${S.state.aspects.map((a) => `<option value="${a}">${a} · ${arLabel(a)}</option>`).join('')}<option value="custom">직접 입력…</option></select><input type="text" id="np_c" placeholder="예: 2:3" style="width:90px" hidden></div>
    <p class="mut">나중에 내보내기 탭에서 바꿀 수 있습니다. 이미 만든 이미지·영상은 비율이 달라지면 내보낼 때 가운데 기준으로 맞춰 잘립니다.</p>
    <div class="row" style="margin-top:14px"><button class="pri" id="np_ok">작품 만들기</button><button id="np_no">취소</button></div>`);
  $('#np_t').focus(); $('#np_no').onclick = closeModal;
  $('#np_a').onchange = (e) => { $('#np_c').hidden = e.target.value !== 'custom'; };
  $('#np_ok').onclick = guard(async () => {
    const p = await api('POST', '/api/projects', { title: $('#np_t').value.trim() || '새 숏드라마', aspect: $('#np_a').value === 'custom' ? $('#np_c').value : $('#np_a').value });
    closeModal(); await loadState(); await loadProject(p.id); S.tab = 'home'; render();
  });
}

// ================= 컷별 제작 =================
function renderWork() {
  const p = S.project;
  if (!p) return ($('#view').innerHTML = '<div class="page"><div class="card">작품이 없습니다. 홈에서 새 작품을 시작하세요.</div></div>');
  const q = S.q.trim().toLowerCase();
  const list = p.cuts.map((c, i) => ({ c, i })).filter(({ c }) => !q || (c.label + c.dialogue + c.imagePrompt).toLowerCase().includes(q));
  $('#view').innerHTML = `<div class="work">
  <section class="left">
    <div class="tools">
      <input type="text" id="search" placeholder="컷 번호·장면 검색" value="${esc(S.q)}" style="margin-bottom:4px">
      <label style="margin:0"><input type="checkbox" id="selAll" ${S.sel.size === p.cuts.length && p.cuts.length ? 'checked' : ''}> 전체</label>
      <button data-gen="image">선택 이미지 생성</button><button data-gen="video">선택 영상 생성</button>
      <button id="retryFailed">실패만 재실행</button><button id="cancelQ">대기 취소</button><button id="addCut">＋ 컷</button>
    </div>
    ${list.map(({ c, i }) => cutRow(c, i)).join('') || '<p class="mut" style="padding:12px">컷이 없습니다</p>'}
    <p class="mut" style="padding:6px 10px">컷 ${list.length}/${p.cuts.length}개</p>
  </section>
  <section class="center" id="center"></section>
  <section class="right" id="right"></section>
  <div class="hist" id="hist" style="--ar:${arCss()}"></div></div>`;
  renderCenter(); renderRight(); renderHist();
  const v = $('#view');
  $('#search').oninput = (e) => { S.q = e.target.value; const pos = e.target.selectionStart; renderWork(); const s = $('#search'); s.focus(); s.setSelectionRange(pos, pos); };
  $('#selAll').onchange = (e) => { S.sel = new Set(e.target.checked ? p.cuts.map((c) => c.id) : []); renderWork(); };
  v.querySelectorAll('[data-gen]').forEach((b) => (b.onclick = guard(() => confirmGenerate([...S.sel], b.dataset.gen))));
  $('#retryFailed').onclick = guard(async () => {
    const ids = p.cuts.filter((c) => c.status[S.kind] === 'failed').map((c) => c.id);
    if (!ids.length) return toast(`실패한 ${S.kind === 'image' ? '이미지' : '영상'} 컷이 없습니다`);
    await confirmGenerate(ids, S.kind);
  });
  $('#cancelQ').onclick = guard(async () => { const r = await api('POST', `/api/projects/${p.id}/cancel`, {}); toast(`${r.cancelled}개 대기 작업을 취소했습니다`); });
  $('#addCut').onclick = guard(async () => { await api('POST', `/api/projects/${p.id}/cuts`, {}); await refresh(); });
  v.querySelectorAll('.cut').forEach((el) => {
    el.onclick = (e) => { if (e.target.closest('input,button')) return; S.cutId = el.dataset.id; renderWork(); };
    $('input[type=checkbox]', el).onchange = (e) => { e.target.checked ? S.sel.add(el.dataset.id) : S.sel.delete(el.dataset.id); };
  });
  v.querySelectorAll('[data-mv]').forEach((b) => (b.onclick = guard(async () => { await api('POST', `/api/projects/${p.id}/move`, { cutId: b.closest('.cut').dataset.id, dir: Number(b.dataset.mv) }); await refresh(); })));
}
function cutRow(c, i) {
  const img = sv(c, 'image'), have = new Set(lib().map((r) => r.id)), miss = c.refs.filter((r) => !have.has(r));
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
  const iv = sv(c, 'image'), vv = sv(c, 'video'), show = S.kind === 'video' ? vv : iv, st = c.status[S.kind];
  const busy = ['queued', 'running'].includes(st);
  el.style.setProperty('--ar', arCss());
  el.innerHTML = `<div class="row"><b>컷 ${esc(c.label)}</b><span class="mut">${esc(c.dialogue.slice(0, 40))}</span></div>
    <div class="seg"><button data-k="image" class="${S.kind === 'image' ? 'on' : ''}">이미지</button><button data-k="video" class="${S.kind === 'video' ? 'on' : ''}">영상</button></div>
    <div class="mut">진행 상태 · <span class="chip ${st}">${STATUS[st]}</span>${busy ? ' 새 버전 생성 중' : ''}</div>
    <div class="stage" id="stage" style="aspect-ratio:${arCss()}">${show ? (S.kind === 'video' ? `<video src="${url(show.file)}" controls loop playsinline></video>` : `<img src="${url(show.file)}">`) : (S.kind === 'video' && iv ? `<img src="${url(iv.file)}" style="opacity:.5">` : '아직 없습니다')}
      ${busy ? `<div class="busy">⏳<small>${STATUS[st]}…</small></div>` : ''}</div>
    <div class="row"><button id="playAll">▶ 전체 순서 미리보기</button>
      <button type="button" onclick="document.getElementById('replace').click()">파일 교체/추가</button><input type="file" id="replace" hidden accept="${S.kind === 'image' ? 'image/*' : 'video/*'}"></div>
    <div class="mut">${S.kind === 'image' ? '이미지' : '영상'} 버전 ${c[S.kind].versions.length}개 — 클릭하면 선택되고 미리보기·내보내기에 반영됩니다</div>
    <div class="vers">${c[S.kind].versions.map((x, i) => `<div class="ver ${x.id === c[S.kind].selected ? 'sel' : ''}" data-v="${x.id}" title="${esc(when(x.createdAt))} · ${x.source}${x.resolution ? ' · ' + x.resolution : ''}">${S.kind === 'image' ? `<img src="${url(x.file)}">` : `<video src="${url(x.file)}#t=0.1" muted preload="metadata"></video>`}<i>v${i + 1}${x.source === 'upload' ? '↑' : ''}</i></div>`).join('') || '<span class="mut">버전 없음</span>'}</div>
    ${c.status.error[S.kind] ? `<div class="err">실패: ${esc(c.status.error[S.kind])}</div>` : ''}`;
  el.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => { S.kind = b.dataset.k; renderCenter(); renderRight(); }));
  el.querySelectorAll('.ver').forEach((b) => (b.onclick = guard(async () => { S.project = await api('POST', `/api/projects/${p.id}/cuts/${c.id}/select`, { kind: S.kind, versionId: b.dataset.v }); renderWork(); })));
  $('#replace').onchange = guard(async (e) => {
    const f = e.target.files[0]; if (!f) return;
    S.project = await api('POST', `/api/projects/${p.id}/cuts/${c.id}/upload?kind=${S.kind}`, undefined, { data: f, name: f.name }); toast('새 버전으로 추가했습니다 (이전 버전 보존)'); renderWork();
  });
  $('#playAll').onclick = playAll;
}
function renderHist() {
  const p = S.project, el = $('#hist');
  const done = p.cuts.filter((c) => sv(c, 'video') || sv(c, 'image'));
  el.innerHTML = `<b style="flex:0 0 auto">결과 이력</b>` + (done.map((c) => {
    const v = sv(c, 'video'), img = sv(c, 'image');
    return `<div class="h ${c.id === S.cutId ? 'sel' : ''}" data-c="${c.id}">${img ? `<img src="${url(img.file)}">` : '<img>'}${v ? '<div class="play">▶</div>' : ''}<div>${esc(c.label)} · v${v ? c.video.versions.findIndex((x) => x.id === v.id) + 1 : '–'}</div></div>`;
  }).join('') || '<span class="mut">아직 완료된 결과가 없습니다</span>');
  el.querySelectorAll('.h').forEach((h) => (h.onclick = () => { S.cutId = h.dataset.c; S.kind = sv(p.cuts.find((c) => c.id === h.dataset.c), 'video') ? 'video' : 'image'; renderWork(); }));
}
function playAll() {
  const p = S.project, stage = $('#stage'); let i = 0, timer;
  const next = () => {
    clearTimeout(timer);
    if (i >= p.cuts.length) return (stage.innerHTML = '끝');
    const c = p.cuts[i++], vv = sv(c, 'video'), iv = sv(c, 'image');
    document.querySelectorAll('.cut').forEach((e) => e.classList.toggle('sel', e.dataset.id === c.id));
    if (vv) { stage.innerHTML = `<video src="${url(vv.file)}" autoplay playsinline></video>`; timer = setTimeout(next, c.duration * 1000); }
    else if (iv) { stage.innerHTML = `<img src="${url(iv.file)}">`; timer = setTimeout(next, c.duration * 1000); }
    else { stage.innerHTML = `컷 ${c.label}: 없음`; timer = setTimeout(next, 800); }
  };
  next();
}

function renderRight() {
  const p = S.project, c = cur(), el = $('#right'); if (!c) return (el.innerHTML = '');
  const L = lib(), byId = Object.fromEntries(L.map((r) => [r.id, r]));
  el.innerHTML = `<h3 style="margin:0">생성 설정 · 컷 ${esc(c.label)}</h3>
    <label>참조 이미지 (${c.refs.filter((r) => byId[r]?.file && byId[r].type !== 'voice').length}장 전송)</label>
    <div class="rthumbs">${c.refs.map((id) => { const r = byId[id]; return `<div class="t">${r?.file && r.type !== 'voice' ? `<img src="${url(r.file)}">` : '<div style="aspect-ratio:3/4;display:flex;align-items:center;justify-content:center" class="mut">없음</div>'}<b>${esc(id)}</b> ${r ? esc(r.name) : '<span class="err">미등록</span>'}${r && !r.file && r.type !== 'voice' ? '<div class="warn">이미지 없음</div>' : ''}</div>`; }).join('') || '<span class="mut">연결된 레퍼런스 없음</span>'}</div>
    <details><summary class="mut" style="cursor:pointer;margin-top:6px">레퍼런스 연결/해제</summary>${L.map((r) => `<span class="chip ref" data-ref="${r.id}" style="cursor:pointer;${c.refs.includes(r.id) ? 'background:var(--ac);color:#fff' : ''}">${esc(r.id)} ${esc(r.name)}</span>`).join('') || '<span class="mut">인물·배경 탭에서 먼저 등록하세요</span>'}</details>
    <label>길이(초) — 타임라인/내보내기 기준</label><input type="number" id="f_duration" min="1" max="60" step="0.5" value="${c.duration}">
    <label>대사</label><textarea id="f_dialogue">${esc(c.dialogue)}</textarea>
    <label>이미지 프롬프트</label><textarea id="f_imagePrompt" style="min-height:100px">${esc(c.imagePrompt)}</textarea>
    <label>영상 프롬프트 (움직임·카메라)</label><textarea id="f_videoPrompt">${esc(c.videoPrompt)}</textarea>
    <label>영상 해상도</label><select id="f_res"><option value="480p">480p (초안·저렴)</option><option value="720p">720p</option><option value="1080p">1080p</option></select>
    <div class="costbox"><small class="mut">다음 ${S.kind === 'image' ? '이미지' : '영상'} 생성 예상 비용</small><div><b id="costVal">…</b></div><small class="mut" id="costNote"></small></div>
    <button class="pri bigbtn" data-one="${S.kind}">${S.kind === 'image' ? '이미지 만들기' : '영상 만들기'}</button>
    <button class="bigbtn" data-one="${S.kind === 'image' ? 'video' : 'image'}">${S.kind === 'image' ? '영상 만들기' : '이미지 만들기'}</button>
    <div class="row" style="margin-top:8px"><button class="danger" id="delCut">컷 삭제</button><span class="mut">프롬프트·ref 수정은 자동 저장</span></div>`;
  $('#f_res').value = S.res;
  $('#f_res').onchange = (e) => { S.res = e.target.value; fillCost(); };
  fillCost();
  async function fillCost() {
    try {
      const pl = await api('POST', `/api/projects/${p.id}/generate/plan`, { cutIds: [c.id], kind: S.kind, resolution: S.res });
      if ($('#costVal')) { $('#costVal').textContent = pl.items.length ? money(pl.estimatedCost) : '—'; $('#costNote').textContent = pl.items.length ? `${S.kind === 'video' ? S.res + ' · ' + pl.items[0].seconds + '초 기준 · ' : ''}설정의 추정 단가` : pl.skipped[0]?.reason || ''; }
    } catch { /* ignore */ }
  }
  const save = guard(async () => {
    S.project = await api('PUT', `/api/projects/${p.id}/cuts/${c.id}`, { duration: $('#f_duration').value, dialogue: $('#f_dialogue').value, imagePrompt: $('#f_imagePrompt').value, videoPrompt: $('#f_videoPrompt').value });
    toast('저장됨'); renderWork();
  });
  ['duration', 'dialogue', 'imagePrompt', 'videoPrompt'].forEach((k) => ($('#f_' + k).onchange = save));
  el.querySelectorAll('[data-ref]').forEach((b) => (b.onclick = guard(async () => {
    const id = b.dataset.ref, refs = c.refs.includes(id) ? c.refs.filter((x) => x !== id) : [...c.refs, id];
    S.project = await api('PUT', `/api/projects/${p.id}/cuts/${c.id}`, { refs }); renderWork();
    $('#right details')?.setAttribute('open', '');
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
  modal(`<h3>${kind === 'image' ? '이미지' : `영상(${pl.resolution})`} 생성 확인</h3>
    ${pl.provider === 'mock' ? '<p class="warn">⚠ 시험(mock) 모드: 실제 API를 호출하지 않습니다</p>' : ''}
    <p><b>${pl.items.length}개</b> 컷 실행 · 동시 최대 ${pl.concurrency}개 · 예상 비용 <b>${money(pl.estimatedCost)}</b> <span class="mut">(설정의 추정 단가 기준)</span></p>
    <table>${pl.items.map((i) => `<tr><td>컷 ${lbl(i.cutId)}</td><td>${i.seconds ? i.seconds + '초' : ''}</td><td>${money(i.cost)}</td></tr>`).join('')}</table>
    ${pl.skipped.length ? `<p class="warn">건너뜀: ${pl.skipped.map((s) => `컷 ${lbl(s.cutId)}(${esc(s.reason)})`).join(', ')}</p>` : ''}
    <div class="row" style="margin-top:12px"><button class="pri" id="go" ${pl.items.length ? '' : 'disabled'}>실행</button><button id="no">취소</button></div>`);
  $('#no').onclick = closeModal;
  $('#go').onclick = guard(async () => { await api('POST', `/api/projects/${p.id}/generate`, { cutIds: ids, kind, resolution: S.res, confirm: true }); closeModal(); S.kind = kind; S.tab = 'work'; await refresh(); toast('생성을 시작했습니다'); });
}

// ================= 인물·배경 =================
function renderLibrary() {
  const refs = lib(), pr = S.project;
  const usedBy = (id) => (pr ? pr.cuts.map((c, i) => (c.refs.includes(id) ? i + 1 : 0)).filter(Boolean) : []);
  const cost = S.state.settings.prices.image;
  const card = (r) => {
    const busy = ['queued', 'running'].includes(r.status);
    const shown = r.pendingFile || r.file;
    if (r.type === 'voice') return `<div class="ref"><audio controls src="${url(r.file)}" style="width:100%"></audio><div><span class="id">${esc(r.id)}</span> ${esc(r.name)}</div><small class="mut">저장만 됨 — 현재 영상 모델은 목소리 파일을 입력받지 않습니다</small><br><button class="danger" data-del="${r.id}">삭제</button></div>`;
    return `<div class="ref rc"><div><span class="id">${esc(r.id)}</span> ${esc(r.name)} <small class="mut">· ${TYPE[r.type]}</small></div>
      <div class="box ${r.pendingFile ? 'pend' : ''}">${shown ? `<a href="${url(shown)}" target="_blank" style="display:contents"><img src="${url(shown)}" loading="lazy"></a>` : '이미지 없음'}</div>
      <div style="margin:4px 0;font-size:12px">${busy ? '<span class="chip running">생성 중…</span>' : r.pendingFile ? '<span class="warn">확인 필요 — 새 이미지</span>' : r.status === 'failed' ? `<span class="err" title="${esc(r.error)}">실패: ${esc((r.error || '').slice(0, 60))}</span>` : r.file ? '<span class="ok">사용 이미지</span>' : '<span class="mut">이미지 없음</span>'}</div>
      <div class="row" style="gap:4px">${r.pendingFile ? `<button class="pri" data-use="${r.id}">이 이미지 사용</button><button data-discard="${r.id}">버리기</button>` : ''}
      <button data-attach="${r.id}">이미지 첨부…</button>${r.prompt && !busy ? `<button data-gen="${r.id}">${r.file || r.pendingFile ? '다시 생성' : 'GPT 생성'} ${money(cost)}</button>` : ''}</div>
      <p data-prompt="${r.id}" title="클릭해서 프롬프트 수정">${r.prompt ? '이미지 프롬프트: ' + esc(r.prompt) : '＋ 이미지 프롬프트 입력'}</p>
      <small class="mut">쓰는 컷: ${usedBy(r.id).join(', ') || '아직 없음'}</small> <button class="danger" data-del="${r.id}" style="float:right;padding:0 6px">삭제</button></div>`;
  };
  const group = (types, title) => { const l = refs.filter((r) => types.includes(r.type)); return l.length ? `<h3>${title} ${l.length}</h3><div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(230px,1fr))">${l.map(card).join('')}</div>` : ''; };
  const need = refs.filter((r) => r.type !== 'voice' && r.prompt && !r.file && !r.pendingFile && !['queued', 'running'].includes(r.status)).length;
  $('#view').innerHTML = `<div class="page" style="max-width:1200px"><div class="card"><div class="row"><b>인물·배경·소품 ${refs.filter((r) => r.type !== 'voice').length}개</b>
      <button class="pri" id="genAll" ${need ? '' : 'disabled'}>이미지 없는 카드 모두 생성 (${need}개)</button></div>
      <p class="mut">Claude가 등록한 카드는 여기에 이미지 없이 나타납니다. 새로 생성하거나 첨부한 이미지는 '확인 필요'로 나타나며, '이 이미지 사용'을 눌러야 컷 생성의 레퍼런스로 쓰입니다. ID(C1, B2…)는 샷 리스트 refs와 자동 연결됩니다.</p></div>
    <div class="card">${group(['character'], '인물')}${group(['background'], '배경')}${group(['prop'], '소품')}${refs.some((r) => r.type !== 'voice') ? '' : '<p class="mut">아직 카드가 없습니다.</p>'}</div>
    <div class="card"><h3>카드 추가</h3><div class="row"><select id="ac_t"><option value="character">인물</option><option value="background">배경</option><option value="prop">소품</option></select><input type="text" id="ac_n" placeholder="이름 (예: 주인공 민지)" style="max-width:220px"><input type="text" id="ac_i" placeholder="ID(비우면 자동)" style="max-width:120px"><input type="file" id="ac_f" accept="image/*"></div>
      <textarea id="ac_p" placeholder="이미지 프롬프트 (예: Character reference sheet, three views side by side on plain light gray background …)" style="margin-top:8px"></textarea><button class="pri" id="ac_ok" style="margin-top:6px">추가</button></div>
    <div class="card">${group(['voice'], '캐릭터 목소리') || '<h3>캐릭터 목소리</h3>'}<div class="row" style="margin-top:8px"><input type="text" id="v_n" placeholder="이름" style="max-width:200px"><input type="text" id="v_i" placeholder="ID(비우면 V1…)" style="max-width:120px"><input type="file" id="v_f" accept="audio/*"><button id="v_ok">목소리 파일 저장</button></div></div></div>`;
  const reload = async () => { await loadState(); renderLibrary(); };
  $('#ac_ok').onclick = guard(async () => {
    const t = $('#ac_t').value, name = $('#ac_n').value, id = $('#ac_i').value, f = $('#ac_f').files[0];
    if (f) { await api('POST', `/api/library?type=${t}&name=${encodeURIComponent(name)}&id=${encodeURIComponent(id)}`, undefined, { data: f, name: f.name }); }
    else await api('POST', '/api/library/card', { type: t, name, id, prompt: $('#ac_p').value });
    if (f && $('#ac_p').value) { const nid = (await api('GET', '/api/state')).library.refs.at(-1).id; await api('PUT', '/api/library/' + nid, { prompt: $('#ac_p').value }); }
    await reload(); toast('추가됨');
  });
  $('#v_ok').onclick = guard(async () => { const f = $('#v_f').files[0]; if (!f) return toast('파일을 고르세요', true); await api('POST', `/api/library?type=voice&name=${encodeURIComponent($('#v_n').value)}&id=${encodeURIComponent($('#v_i').value)}`, undefined, { data: f, name: f.name }); await reload(); });
  const genConfirm = guard(async (ids) => {
    const pl = await api('POST', '/api/library/generate/plan', { ids });
    modal(`<h3>인물·배경 이미지 생성 확인</h3>${pl.provider === 'mock' ? '<p class="warn">⚠ 시험(mock) 모드</p>' : ''}<p><b>${pl.items.length}장</b> · 동시 최대 ${pl.concurrency} · 예상 <b>${money(pl.estimatedCost)}</b> <span class="mut">(추정 단가)</span></p>
      ${pl.skipped.length ? `<p class="warn">건너뜀: ${pl.skipped.map((s) => esc(s.refId + ' ' + s.reason)).join(', ')}</p>` : ''}<div class="row"><button class="pri" id="go" ${pl.items.length ? '' : 'disabled'}>실행</button><button id="no">취소</button></div>`);
    $('#no').onclick = closeModal;
    $('#go').onclick = guard(async () => { await api('POST', '/api/library/generate', { ids, confirm: true }); closeModal(); await reload(); });
  });
  $('#genAll').onclick = () => genConfirm(refs.filter((r) => r.type !== 'voice' && r.prompt && !r.file && !r.pendingFile).map((r) => r.id));
  const on = (sel, key, fn) => document.querySelectorAll(sel).forEach((b) => (b.onclick = guard(() => fn(b.dataset[key]))));
  on('[data-gen]', 'gen', (id) => genConfirm([id]));
  on('[data-use]', 'use', async (id) => { await api('POST', `/api/library/${id}/use`, {}); await reload(); });
  on('[data-discard]', 'discard', async (id) => { await api('POST', `/api/library/${id}/discard`, {}); await reload(); });
  on('[data-del]', 'del', async (id) => { if (confirm(id + ' 카드를 삭제할까요?')) { await api('DELETE', '/api/library/' + id); await reload(); } });
  on('[data-prompt]', 'prompt', async (id) => { const r = refs.find((x) => x.id === id); const v = prompt('이미지 프롬프트', r.prompt); if (v != null) { await api('PUT', '/api/library/' + id, { prompt: v }); await reload(); } });
  on('[data-attach]', 'attach', (id) => new Promise((res) => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*';
    i.onchange = guard(async () => { const f = i.files[0]; if (f) { await api('POST', `/api/library/${id}/image`, undefined, { data: f, name: f.name }); await reload(); toast('이미지를 연결했습니다'); } res(); });
    i.click();
  }));
}

// ================= Claude 요청 (승인 대기열) / JSON 가져오기 =================
const FORMAT = `{
  "title": "작품 제목", "aspect": "9:16", "plot": "플롯 요약", "script": "대본 전문",
  "references": [
    { "id": "C1", "type": "character", "name": "주인공 민지", "prompt": "Character reference sheet, three views …" },
    { "id": "B1", "type": "background", "name": "회장실", "prompt": "…" }
  ],
  "cuts": [
    { "id": "S01", "duration": 5, "dialogue": "컷 대사",
      "imagePrompt": "이미지 프롬프트", "videoPrompt": "움직임·카메라 프롬프트",
      "refs": ["C1", "B1"] }
  ]
}`;
async function renderInbox() {
  const items = await api('GET', '/api/inbox');
  const name = (id) => S.state.projects.find((p) => p.id === id)?.title || id;
  const gens = items.filter((i) => i.type === 'generate' && i.status === 'pending');
  const others = items.filter((i) => !(i.type === 'generate' && i.status === 'pending'));
  const detail = (it) => {
    const d = it.payload;
    if (it.type === 'import') return `${d.projectId ? `<b>${esc(name(d.projectId))}</b>에 컷 추가` : `새 작품 <b>${esc(d.project.title || '(제목 없음)')}</b>`} · ${d.project.cuts.length}컷${d.project.references.length ? ` · 인물·배경 카드 ${d.project.references.length}개` : ''}`;
    if (it.type === 'edit') return `<b>${esc(name(d.projectId))}</b> 컷 ${Object.keys(d.edits).length}개 수정안`;
    if (it.type === 'generate') return `<b>${esc(name(d.projectId))}</b> ${d.kind === 'image' ? '이미지' : `영상 ${d.resolution}`} 생성 ${d.cutIds.length}컷 요청`;
    const pr = S.project?.id === d.projectId ? S.project : null;
    const lab = (id) => pr?.cuts.find((c) => c.id === id)?.label ?? id;
    const old = (id) => (pr ? pr.cuts.find((c) => c.id === id)?.duration : '?');
    return `<b>${esc(name(d.projectId))}</b> 순서·길이 변경 (이미지·영상·버전 유지)<table><tr><th>새 순서</th><th>컷</th><th>길이</th></tr>${d.order.map((id, i) => `<tr><td>${i + 1}</td><td>${esc(lab(id))}</td><td>${d.durations[id] != null ? `${old(id)}s → <b>${d.durations[id]}s</b>` : (old(id) ?? '') + 's'}</td></tr>`).join('')}</table>`;
  };
  const total = gens.reduce((a, g) => a + (g.plan?.estimatedCost || 0), 0);
  const label = { import: '작품 전달', reorder: '순서·길이 변경', edit: '컷 수정', generate: '생성 요청' };
  $('#view').innerHTML = `<div class="page" style="max-width:1100px">
    <div class="card"><h3>Claude 요청 <span class="mut" style="font-size:13px">승인 대기 ${gens.length}건 · 합계 예상 ${money(total)}</span></h3>
      <p class="mut">Claude가 대화에서 보낸 요청이 여기에 들어옵니다. 생성은 항상 여기서 비용을 확인하고 승인해야 시작됩니다.</p>
      ${gens.length ? `<table><tr><th></th><th>요청</th><th>상태</th><th>종류·해상도</th><th>대상 컷</th><th>예상 비용</th><th>요청 시각</th></tr>${gens.map((g) => { const pr = S.project?.id === g.payload.projectId ? S.project : null; return `<tr><td><input type="checkbox" data-g="${g.id}" checked></td><td>${esc(name(g.payload.projectId))}${g.note ? `<br><small class="mut">${esc(g.note)}</small>` : ''}</td><td><span class="chip queued">승인 대기</span></td><td>${g.payload.kind === 'image' ? 'GPT Image' : 'Seedance · ' + g.payload.resolution}</td><td>${g.payload.cutIds.map((id) => esc(pr?.cuts.find((c) => c.id === id)?.label ?? '?')).join(', ')}${g.plan?.skipped?.length ? `<br><small class="warn">건너뜀 ${g.plan.skipped.length}</small>` : ''}</td><td>${g.plan ? money(g.plan.estimatedCost) : '—'}</td><td>${when(g.createdAt)}</td></tr>`; }).join('')}</table>
      <div class="row" style="margin-top:10px"><button id="apSel">선택 승인·생성</button><button class="pri" id="apAll">모두 승인·생성 (${gens.length}건 · ${money(total)})</button><button id="rjSel">선택 요청 거절</button></div>` : '<p class="mut">승인 대기 중인 생성 요청이 없습니다 — Claude에게 컷 생성을 요청해 달라고 하세요 (request_generation).</p>'}</div>
    <div class="card"><h3>그 밖의 요청·이력</h3>${others.length ? others.map((it) => `<div class="card" style="background:var(--panel2)"><div class="row"><b>${label[it.type]}</b><span class="mut">${when(it.createdAt)}</span><span class="chip ${it.status === 'applied' ? 'done' : it.status === 'rejected' ? 'failed' : 'queued'}">${{ pending: '검토 대기', applied: '적용됨', rejected: '거절됨' }[it.status]}</span></div>
      <div>${detail(it)}</div>${it.note ? `<p class="mut">메모: ${esc(it.note)}</p>` : ''}
      ${it.status === 'pending' ? `<div class="row"><button class="pri" data-apply="${it.id}">적용</button><button data-rej="${it.id}">거절</button></div>` : ''}</div>`).join('') : '<p class="mut">없음</p>'}</div>
    <div class="card"><h3>JSON으로 직접 가져오기</h3><p class="mut">Claude 채팅에서 아래 형식의 JSON을 받아 붙여넣으면 새 작품이 됩니다 (연결 없이도 사용 가능).</p>
      <textarea id="jsonIn" style="min-height:160px;font-family:monospace" placeholder='${esc(FORMAT)}'></textarea>
      <div class="row" style="margin-top:8px"><button class="pri" id="doImport">새 작품으로 가져오기</button><button id="doAppend" ${S.project ? '' : 'disabled'}>현재 작품 끝에 추가</button><button id="copyFmt">형식 복사</button></div></div></div>`;
  const after = async (r) => { await loadState(); if (r?.projectId) await loadProject(r.projectId); renderHeader(); };
  document.querySelectorAll('[data-apply]').forEach((b) => (b.onclick = guard(async () => { const r = await api('POST', `/api/inbox/${b.dataset.apply}/apply`, {}); await after(r); toast('적용했습니다'); renderInbox(); })));
  document.querySelectorAll('[data-rej]').forEach((b) => (b.onclick = guard(async () => { await api('POST', `/api/inbox/${b.dataset.rej}/reject`, {}); await loadState(); renderInbox(); })));
  const approve = guard(async (ids) => {
    if (!ids.length) return toast('요청을 선택하세요', true);
    const sum = gens.filter((g) => ids.includes(g.id)).reduce((a, g) => a + (g.plan?.estimatedCost || 0), 0);
    if (!confirm(`${ids.length}건을 승인해 유료 생성을 시작합니다. 예상 비용 ${money(sum)}`)) return;
    let r; for (const id of ids) r = await api('POST', `/api/inbox/${id}/apply`, {});
    await after(r); S.tab = 'work'; render(); toast('생성을 시작했습니다');
  });
  const picked = () => [...document.querySelectorAll('[data-g]:checked')].map((x) => x.dataset.g);
  if ($('#apAll')) { $('#apAll').onclick = () => approve(gens.map((g) => g.id)); $('#apSel').onclick = () => approve(picked()); $('#rjSel').onclick = guard(async () => { for (const id of picked()) await api('POST', `/api/inbox/${id}/reject`, {}); await loadState(); renderInbox(); }); }
  const imp = (append) => guard(async () => {
    let json; try { json = JSON.parse($('#jsonIn').value); } catch { throw new Error('JSON 형식 오류'); }
    const r = await api('POST', '/api/import', { json, projectId: append ? S.project.id : undefined });
    await loadState(); await loadProject(r.projectId); S.tab = 'home'; render(); toast('가져왔습니다');
  });
  $('#doImport').onclick = imp(false); $('#doAppend').onclick = imp(true);
  $('#copyFmt').onclick = () => navigator.clipboard.writeText(FORMAT).then(() => toast('복사됨'));
}

// ================= 내보내기 =================
function renderExport() {
  const p = S.project; if (!p) return ($('#view').innerHTML = '<div class="page">작품을 선택하세요</div>');
  const total = p.cuts.reduce((s, c) => s + c.duration, 0);
  const noVideo = p.cuts.filter((c) => !c.video.selected);
  $('#view').innerHTML = `<div class="page"><div class="card"><h3>${esc(p.title)} — ${p.cuts.length}컷 · ${total}초</h3>
    <div class="row"><label style="margin:0">화면비 <select id="asp">${[...new Set([...S.state.aspects, p.aspect])].map((a) => `<option value="${a}" ${a === p.aspect ? 'selected' : ''}>${a} · ${arLabel(a)}</option>`).join('')}<option value="custom">직접 입력…</option></select></label><input type="text" id="aspC" placeholder="예: 2:3" style="width:90px" hidden></div>
    <p class="mut">비율이 다른 컷은 가운데 기준으로 맞춰 잘립니다. 영상 모델은 지원하는 가장 가까운 비율로 생성됩니다 (이미 만든 컷은 그대로).</p>
    <p>${noVideo.length ? `<span class="warn">영상 없는 컷: ${noVideo.map((c) => c.label).join(', ')} (이미지가 있으면 정지 이미지로 대체, 없으면 건너뜀)</span>` : '<span class="ok">모든 컷에 선택된 영상이 있습니다</span>'}</p>
    <p class="mut">타임라인 순서대로 배치하고 각 컷 길이에 맞춰 자릅니다(짧으면 마지막 프레임 유지). 생성 API 키는 필요 없습니다.</p></div>
    <div class="card"><h3>배경음악·오디오</h3>
      <div class="row">${p.music ? `<span>🎵 ${esc(p.music.name)}</span><audio controls src="${url(p.music.file)}"></audio><button class="danger" id="rmMusic">제거</button>` : '<span class="mut">음악 없음</span>'}<input type="file" id="musicIn" accept="audio/*"></div>
      <div class="row"><label style="margin:0">음악 볼륨 <input type="number" id="mv" min="0" max="2" step="0.05" value="${p.musicVolume}" style="width:90px"></label>
      <label style="margin:0">원본 컷 오디오 볼륨 <input type="number" id="ov" min="0" max="2" step="0.05" value="${p.origVolume}" style="width:90px"></label></div></div>
    <div class="card"><h3>출력</h3><div class="row"><select id="q">${Object.entries(S.state.presets).map(([k, v]) => `<option value="${k}">${v.label}${k === 'draft' ? ' (빠른 초안)' : ''}</option>`).join('')}</select><button class="pri" id="doExp">MP4 내보내기</button><span id="expSt" class="mut"></span></div>
      <table>${p.exports.map((e) => `<tr><td>${when(e.createdAt)}</td><td>${esc(e.label)}</td><td>${e.seconds}s · ${e.cuts}컷</td><td><a href="${url(e.file)}" download style="color:var(--ac)">다운로드</a></td><td>${e.warnings.length ? `<span class="warn" title="${esc(e.warnings.join('\n'))}">경고 ${e.warnings.length}</span>` : ''}</td></tr>`).join('')}</table></div></div>`;
  const saveVol = guard(async () => { S.project = await api('PUT', '/api/projects/' + p.id, { musicVolume: $('#mv').value, origVolume: $('#ov').value }); toast('저장됨'); });
  $('#mv').onchange = saveVol; $('#ov').onchange = saveVol;
  $('#asp').onchange = guard(async (e) => {
    if (e.target.value === 'custom') { $('#aspC').hidden = false; $('#aspC').focus(); return; }
    S.project = await api('PUT', '/api/projects/' + p.id, { aspect: e.target.value }); await loadState(); toast('화면비 변경됨'); renderExport();
  });
  $('#aspC').onchange = guard(async (e) => { S.project = await api('PUT', '/api/projects/' + p.id, { aspect: e.target.value }); await loadState(); toast('화면비 변경됨'); renderExport(); });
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
    <p class="mut">Claude에는 프로젝트 읽기와 "요청 보내기"만 열립니다. 생성은 요청만 가능하고 앱에서 비용을 보고 승인해야 시작되며, API 키·파일 삭제는 불가합니다.</p></div>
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
function render() { renderHeader(); ({ home: renderHome, work: renderWork, library: renderLibrary, inbox: renderInbox, export: renderExport, settings: renderSettings })[S.tab](); }
async function refresh() { await loadState(); await loadProject(); render(); }

document.querySelectorAll('#tabs button').forEach((b) => (b.onclick = () => { S.tab = b.dataset.tab; render(); }));
$('#projectSel').onchange = guard(async (e) => { S.sel.clear(); S.cutId = null; await loadProject(e.target.value); render(); });
$('#newProject').onclick = newProjectModal;
$('#modal').onclick = (e) => { if (e.target.id === 'modal') closeModal(); };

// 서버 이벤트: 생성 진행 상태 실시간 반영 (입력 중이면 오른쪽 패널은 건드리지 않음)
let evT;
new EventSource('/api/events').onmessage = (m) => {
  clearTimeout(evT);
  evT = setTimeout(guard(async () => {
    const e = JSON.parse(m.data);
    await loadState();
    if (e.scope === 'project' && e.id === S.project?.id) await loadProject();
    if (S.tab === 'work' && S.project) { if (!document.activeElement?.closest('.right,.tools')) renderWork(); }
    else if (S.tab === 'inbox' && e.scope === 'inbox') renderInbox();
    else if (S.tab === 'library' && ['library', 'project'].includes(e.scope) && !document.activeElement?.closest('.card input, .card textarea')) renderLibrary();
  }), 150);
};
(async () => { await loadState(); await loadProject(S.state.projects[0]?.id); render(); })();

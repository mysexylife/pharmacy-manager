import {
  h, api, errorBox, guard, badge, confirmDelete, formatDate, parseDate, todayKST, toast, telLink, pageHead, searchBox, rowMenu, dateInput,
} from './lib.js';
import { sheet, cell, revealRow } from './sheet.js';
import { created, deleted, patched } from './undo.js';

// 저장된 숫자(900315 / 19900315)를 90.03.15 / 1990.03.15 로 보여 준다
const birthText = (d) => (d.length === 6 ? `${d.slice(0, 2)}.${d.slice(2, 4)}.${d.slice(4)}` : d.length === 8 ? `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6)}` : d);

export const CS_CATEGORIES = [
  ['side_effect', '부작용'],
  ['refund', '환불'],
  ['reservation', '예약'],
  ['order', '제품 주문'],
  ['other', '기타'],
];

// 고객 응대(CS) 현황: 부작용·환불 호소, 제품 주문 부탁, 예약(달력 등)을 한 줄에 한 건씩 적는다.
// 처리 중(기본) · 전체 · 완료 내역을 고르고, 종류는 드롭다운으로 거른다. 처리 중인 건은 약속 날짜가 빠른 순서이고 맨 아래 입력 행에 쓴다.
export function csView() {
  const err = errorBox();
  const stats = h('div', { class: 'stats' });
  const body = h('div', { class: 'card flush' });
  const tabBox = h('div');
  const list = h('div');
  let tab = 'open';   // open(처리 중, 기본) | all(전체) | done(완료 내역)
  let category = '';  // '' = 모든 종류
  let year = '';      // '' = 모든 연도 (접수일 기준)
  let years = [];
  let query = '';
  let counts = { open: 0, late: 0, done: 0 };
  let lastDate = todayKST();
  let refocus = false;
  let justAdded = null;
  let refs = {};

  const load = guard(err, async () => {
    const d = await api('GET', `/api/cs?status=${tab}&category=${category}&year=${year}&q=${encodeURIComponent(query.trim())}`);
    counts = d.counts;
    years = d.years;
    const items = d.items;
    stats.replaceChildren(
      h('div', { class: 'stat' }, h('span', {}, '처리 중'), h('b', {}, `${counts.open}건`)),
      h('div', { class: 'stat' }, h('span', {}, '부작용·환불 처리 중'), h('b', { class: counts.side_effect + counts.refund ? 'neg' : '' }, `${counts.side_effect + counts.refund}건`)),
      h('div', { class: 'stat' }, h('span', {}, '예약·주문 대기'), h('b', {}, `${counts.reservation + counts.order}건`)),
      h('div', { class: 'stat' }, h('span', {}, '약속 날짜 지남'), h('b', { class: counts.late ? 'neg' : '' }, `${counts.late}건`)));
    drawTabs();
    list.replaceChildren(table(items));
    if (justAdded != null) { revealRow(justAdded); justAdded = null; }
    if (refocus) { refs.name?.focus({ preventScroll: true }); refocus = false; }
  });
  const act = (fn, message) => guard(err, async (...a) => {
    await fn(...a);
    const text = typeof message === 'function' ? message(...a) : message;
    if (text) toast(text);
    await load();
  });

  // 상태 선택(전체 · 처리 중 · 완료 내역)과 종류 드롭다운. 처리 중이 기본이라 눈에 띄게 만든다.
  function drawTabs() {
    const states = [['all', '전체', counts.open + counts.done], ['open', '처리 중', counts.open], ['done', '완료 내역', counts.done]];
    tabBox.replaceChildren(h('div', { class: 'csfilter' },
      h('div', { class: 'tabstrip cstabs', role: 'tablist', 'aria-label': '보기' }, states.map(([v, t, n]) => h('button', {
        type: 'button', role: 'tab', 'data-key': v, 'aria-selected': String(v === tab), onclick: () => { tab = v; load(); },
      }, t, h('span', { class: 'cnt' }, n)))),
      h('div', { class: 'filters' },
        h('label', { class: 'catfilter' }, '종류',
          h('select', { 'aria-label': '종류별 보기', class: category ? 'on' : '', onchange: (e) => { category = e.target.value; load(); } },
            h('option', { value: '' }, '전체 종류'),
            CS_CATEGORIES.map(([v, t]) => h('option', { value: v, selected: v === category }, t)))),
        h('label', { class: 'catfilter' }, '연도',
          h('select', { 'aria-label': '연도별 보기', class: year ? 'on' : '', onchange: (e) => { year = e.target.value; load(); } },
            h('option', { value: '' }, '전체 연도'),
            (years.includes(year) || !year ? years : [year, ...years]).map((y) => h('option', { value: y, selected: y === year }, `${y}년`)))))));
  }

  const COLS = ['128px', '96px', 'minmax(84px, 104px)', '100px', '120px', 'minmax(120px, 1fr)', '128px', 'minmax(120px, 1fr)', '56px', '38px'];

  function categorySelect(value, onchange) {
    return h('select', { class: 'catsel', 'aria-label': '종류', onchange },
      CS_CATEGORIES.map(([v, t]) => h('option', { value: v, selected: v === value }, t)));
  }

  function table(items) {
    const doneTab = tab === 'done';
    const rows = items.map((c) => h('tr', { 'data-id': c.id, class: `${c.done ? 'paid' : ''} ${c.late ? 'overdue-row' : ''}` },
      h('td', { 'data-label': '접수일', 'data-edit': 'date', 'data-raw': formatDate(c.date) }, formatDate(c.date)),
      h('td', { 'data-label': '종류' }, categorySelect(c.category,
        act((e) => patched(`/api/cs/${c.id}`, { category: c.category }, { category: e.target.value }, `${c.name} 종류`), '종류를 고쳤어요'))),
      h('td', { 'data-label': '고객', 'data-edit': 'name', 'data-raw': c.name }, h('span', { class: 'namebtn' }, c.name)),
      h('td', { 'data-label': '생년월일', 'data-edit': 'birth', 'data-raw': c.birth }, birthText(c.birth)),
      h('td', { 'data-label': '연락처', 'data-edit': 'phone', 'data-raw': c.phone }, c.phone),
      h('td', { 'data-label': '내용', 'data-edit': 'content', 'data-raw': c.content }, c.content),
      doneTab
        ? h('td', { 'data-label': '완료일' }, c.done_date ? formatDate(c.done_date) : '')
        : h('td', { 'data-label': '약속 날짜', 'data-edit': 'due_date', 'data-raw': c.due_date ? formatDate(c.due_date) : '' },
          c.due_date ? formatDate(c.due_date) : '', c.late && badge('지남', 'danger')),
      h('td', { 'data-label': '처리 결과' }, h('input', { class: 'note', type: 'text', 'aria-label': '처리 결과', value: c.result, placeholder: '처리 결과',
        onchange: act((e) => patched(`/api/cs/${c.id}`, { result: c.result }, { result: e.target.value }, `${c.name} 처리 결과`)) })),
      h('td', { 'data-label': '완료' }, h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: !!c.done, 'aria-label': `${c.name} 완료`,
          onchange: act((e) => patched(`/api/cs/${c.id}`, { done: c.done }, { done: e.target.checked }, `${c.name} 완료 표시`),
            (e) => (e.target.checked ? '완료로 기록했어요 (완료 내역으로 이동)' : '처리 중으로 되돌렸어요')) }))),
      h('td', {}, rowMenu(act(async () => {
        if (confirmDelete(`${c.name} 응대 기록`)) await deleted('cs_cases', c.id, `${c.name} 고객 응대`);
      }), [
        ...(c.phone ? [['전화 걸기', () => { location.href = `tel:${c.phone.replace(/[^0-9+]/g, '')}`; }]] : []),
      ]))));
    const heads = [['접수일'], ['종류'], ['고객'], ['생년월일'], ['연락처'], ['내용', false, true], [doneTab ? '완료일' : '약속 날짜'], ['처리 결과', false, true], ['완료'], ['']];
    const card = sheet({
      cols: COLS, heads, rows, addCells: doneTab ? null : buildAddRow(), focusEl: refs.name, className: 'cssheet', filterKey: `cs-${tab}`,
      onEdit: async (id, field, value, before) => {
        await patched(`/api/cs/${id}`, { [field]: before }, { [field]: value }, '고객 응대 고치기');
        toast('고쳤어요');
        await load();
      },
    });
    if (!rows.length) {
      card.querySelector('tbody').append(h('tr', { class: 'emptyrow' }, h('td', { colspan: COLS.length },
        doneTab ? '완료한 건이 없습니다.' : query || category || year ? '조건에 맞는 건이 없습니다.' : '')));
    }
    return card;
  }

  // 입력 줄: 새 건은 항상 처리 중으로 들어간다.
  function buildAddRow() {
    const date = dateInput('date', lastDate);
    const catSel = h('select', { name: 'category', 'aria-label': '종류' },
      CS_CATEGORIES.map(([v, t]) => h('option', { value: v, selected: v === (category || 'side_effect') }, t)));
    const text = (name, label, extra = {}) => h('input', { name, type: 'text', autocomplete: 'off', placeholder: label, 'aria-label': label, ...extra });
    const name = text('name', '고객');
    const birth = text('birth', '생년월일', { inputmode: 'numeric', maxLength: 10, title: '숫자 6자리(900315) 또는 8자리(19900315)' });
    const phone = text('phone', '연락처', { inputmode: 'tel' });
    const content = text('content', '내용');
    const due = text('due_date', '약속 날짜', { inputmode: 'numeric' });
    due.addEventListener('input', () => due.setCustomValidity(''));
    due.addEventListener('blur', () => {
      const iso = parseDate(due.value);
      if (iso) due.value = formatDate(iso);
    });
    const result = text('result', '처리 결과');
    refs = { name };
    const send = guard(err, async () => {
      try {
        const iso = date.value();
        if (!iso) throw new Error('날짜를 다시 확인하세요 (예: 26.10.31)');
        if (due.value.trim() && !parseDate(due.value)) throw new Error('약속 날짜를 다시 확인하세요 (예: 26.10.31)');
        const made = await created('cs_cases', `${name.value} 고객 응대`, api('POST', '/api/cs', {
          date: iso, category: catSel.value, name: name.value, birth: birth.value, phone: phone.value, content: content.value, due_date: due.value, result: result.value,
        }));
        lastDate = iso;
        justAdded = made.id;
        refocus = true;
        toast('응대 기록을 추가했어요');
        await load();
      } catch (ex) {
        toast(ex.message, 'error');
        throw ex;
      }
    });
    for (const el of [date.input, name, birth, phone, content, due, result]) {
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    }
    return [
      cell('접수일', date.node), cell('종류', catSel), cell('고객', name), cell('생년월일', birth), cell('연락처', phone),
      cell('내용', content), cell('약속 날짜', due), cell('처리 결과', result),
      h('div', { class: 'cell hide-sm' }),
      h('div', { class: 'cell' }, h('button', { type: 'button', class: 'btn small', onclick: send }, '추가')),
    ];
  }

  body.append(tabBox, list);
  load();
  return h('div', {},
    pageHead('고객 응대 현황', searchBox('고객명·생년월일·연락처·내용 검색', (v) => { query = v; load(); })),
    err, stats, body);
}

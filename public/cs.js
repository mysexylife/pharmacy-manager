import {
  h, api, errorBox, guard, submit, dateField, field, tabs, badge, confirmDelete, formatDate, todayKST, toast, telLink, pageHead, searchBox, rowMenu,
  foldPair, segmented, editable,
} from './lib.js';
import { created, deleted, patched } from './undo.js';

export const CS_CATEGORIES = [
  ['side_effect', '부작용', 'danger'],
  ['refund', '환불', 'warn'],
  ['reservation', '예약', 'info'],
  ['order', '제품 주문', 'info'],
  ['other', '기타', ''],
];
const catName = (c) => CS_CATEGORIES.find(([v]) => v === c)?.[1] ?? c;
const catKind = (c) => CS_CATEGORIES.find(([v]) => v === c)?.[2] ?? '';

// 고객 응대(CS) 현황: 부작용·환불 호소, 제품 주문 부탁, 해마다 반복되는 예약(달력 등)을 한 줄에 한 건씩 관리한다.
// 처리 중인 건은 약속 날짜가 빠른 순서로 보이고, 완료하면 "완료 내역"으로 간다.
// "매년 반복"을 켜 두고 완료하면 다음 해 같은 건이 자동으로 새로 생긴다.
export function csView() {
  const err = errorBox();
  const stats = h('div', { class: 'stats' });
  const body = h('div', { class: 'card flush' });
  const tabBox = h('div');
  const list = h('div', { class: 'tablewrap' });
  let status = 'open'; // open(처리 중) | done(완료 내역)
  let category = '';   // '' = 전체
  let query = '';
  let counts = { open: 0, done: 0 };
  let justAdded = null;

  const load = guard(err, async () => {
    const d = await api('GET', `/api/cs?status=${status}&category=${category}&q=${encodeURIComponent(query.trim())}`);
    counts = d.counts;
    stats.replaceChildren(
      h('div', { class: 'stat' }, h('span', {}, '처리 중'), h('b', {}, `${counts.open}건`)),
      h('div', { class: 'stat' }, h('span', {}, '부작용·환불 처리 중'), h('b', { class: counts.side_effect + counts.refund ? 'neg' : '' }, `${counts.side_effect + counts.refund}건`)),
      h('div', { class: 'stat' }, h('span', {}, '예약·주문 대기'), h('b', {}, `${counts.reservation + counts.order}건`)),
      h('div', { class: 'stat' }, h('span', {}, '약속 날짜 지남'), h('b', { class: counts.late ? 'neg' : '' }, `${counts.late}건`)));
    tabBox.replaceChildren(h('div', { class: 'row between csbar' },
      tabs('보기', [['open', '처리 중', counts.open], ['done', '완료 내역', counts.done]], status, (v) => { status = v; load(); }),
      segmented('종류', [['', '전체'], ...CS_CATEGORIES.map(([v, t]) => [v, t])], category, (v) => { category = v; load(); })));
    list.replaceChildren(table(d.items));
    if (justAdded != null) {
      const id = justAdded;
      justAdded = null;
      setTimeout(() => {
        const tr = document.querySelector(`.cstable tr[data-id="${id}"]`);
        tr?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        tr?.classList.add('justadded');
        setTimeout(() => tr?.classList.remove('justadded'), 2200);
      }, 60);
    }
  });
  const act = (fn, message) => guard(err, async (...a) => {
    await fn(...a);
    if (message) toast(message);
    await load();
  });
  const edit = (c, field, label) => async (value) => {
    await patched(`/api/cs/${c.id}`, { [field]: c[field] ?? '' }, { [field]: value }, `${c.name} ${label}`);
    toast('고쳤어요');
    await load();
  };

  function table(items) {
    const doneTab = status === 'done';
    const heads = ['접수일', '종류', '고객', '연락처', '내용', doneTab ? '완료일' : '약속 날짜', '처리 결과', doneTab ? '되돌리기' : '완료', ''];
    const rows = items.map((c) => h('tr', { 'data-id': c.id, class: c.done ? 'paid' : c.late ? 'overdue-row' : '' },
      h('td', { 'data-label': '접수일' }, formatDate(c.date)),
      h('td', { 'data-label': '종류' }, badge(catName(c.category), catKind(c.category))),
      editable(h('td', { 'data-label': '고객' }, c.name), c.name, edit(c, 'name', '고객 이름'), '고객 이름'),
      editable(h('td', { 'data-label': '연락처' }, c.phone ? telLink(c.phone) : ''), c.phone, edit(c, 'phone', '연락처'), '연락처'),
      editable(h('td', { class: 'cscontent', 'data-label': '내용' }, c.content), c.content, edit(c, 'content', '내용'), '내용'),
      doneTab
        ? h('td', { 'data-label': '완료일' }, c.done_date ? formatDate(c.done_date) : '')
        : editable(h('td', { 'data-label': '약속 날짜' }, c.due_date ? formatDate(c.due_date) : h('span', { class: 'muted' }, '-'),
          c.late && badge('지남', 'danger'), c.repeat_yearly ? badge('매년', 'quiet') : null),
        c.due_date ? formatDate(c.due_date) : '', async (v) => {
          await patched(`/api/cs/${c.id}`, { due_date: c.due_date ?? '' }, { due_date: v }, `${c.name} 약속 날짜`);
          toast('고쳤어요');
          await load();
        }, '약속 날짜'),
      h('td', { 'data-label': '처리 결과' }, h('input', { class: 'note', type: 'text', 'aria-label': '처리 결과', value: c.result, placeholder: '처리 내용',
        onchange: act((e) => patched(`/api/cs/${c.id}`, { result: c.result }, { result: e.target.value }, `${c.name} 처리 결과`)) })),
      h('td', { 'data-label': doneTab ? '되돌리기' : '완료' }, h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: !!c.done, 'aria-label': `${c.name} ${doneTab ? '처리 중으로 되돌리기' : '완료'}`,
          onchange: act((e) => patched(`/api/cs/${c.id}`, { done: c.done }, { done: e.target.checked }, `${c.name} ${e.target.checked ? '완료' : '완료 취소'}`),
            doneTab ? '처리 중으로 되돌렸어요' : c.repeat_yearly ? '완료로 기록했어요 (내년 건이 자동으로 생겼어요)' : '완료로 기록했어요') }),
        doneTab ? '처리 중으로' : '완료')),
      h('td', {}, rowMenu(act(async () => {
        if (confirmDelete(`${c.name} ${catName(c.category)} 건`)) await deleted('cs_cases', c.id, `${c.name} 고객 응대`);
      }), [
        [c.repeat_yearly ? '매년 반복 끄기' : '매년 반복 켜기', act(() => patched(`/api/cs/${c.id}`, { repeat_yearly: c.repeat_yearly }, { repeat_yearly: !c.repeat_yearly }, `${c.name} 매년 반복`))],
        ...(c.phone ? [['전화 걸기', () => { location.href = `tel:${c.phone.replace(/[^0-9+]/g, '')}`; }]] : []),
      ]))));
    return h('table', { class: 'cstable' },
      h('thead', {}, h('tr', {}, heads.map((t) => h('th', {}, t)))),
      h('tbody', {}, rows.length ? rows : h('tr', { class: 'emptyrow' }, h('td', { colspan: heads.length },
        query || category ? '조건에 맞는 건이 없습니다.' : doneTab ? '완료한 건이 없습니다.' : '처리 중인 건이 없습니다.'))));
  }

  // 새 건 입력: "+ 새 응대 기록" 버튼으로 펼친다
  const add = foldPair('새 응대 기록', ({ close }) => {
    const form = h('form', { class: 'row', onsubmit: submit(err, async (fd, f) => {
      const made = await created('cs_cases', `${fd.get('name')} 고객 응대`, api('POST', '/api/cs', {
        date: fd.get('date'), category: fd.get('category'), name: fd.get('name'), phone: fd.get('phone'),
        content: fd.get('content'), due_date: fd.get('due_date'), repeat_yearly: fd.has('repeat_yearly'),
      }));
      justAdded = made.id;
      f.reset();
      close();
      toast('응대 기록을 추가했어요');
      status = 'open';
      category = '';
      await load();
    }) },
    h('label', { class: 'f narrow' }, '종류',
      h('select', { name: 'category', required: true }, CS_CATEGORIES.map(([v, t]) => h('option', { value: v }, t)))),
    dateField('접수일'),
    field('고객 이름', 'name', { required: true, cls: 'narrow' }),
    field('연락처', 'phone', { inputmode: 'tel', cls: 'narrow' }),
    field('내용', 'content', { cls: 'wide', placeholder: '예: 두통약 복용 후 두드러기 호소 / 2027년 달력 1부 예약 / ○○연고 2개 주문' }),
    h('label', { class: 'f narrow' }, '약속 날짜 (선택)',
      h('input', { name: 'due_date', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: '예: 27.01.05' })),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'repeat_yearly' }), '매년 반복 (완료하면 다음 해 건이 자동으로 생김)'),
    h('button', { class: 'btn', type: 'submit' }, '기록 추가'));
    return form;
  });

  body.append(tabBox, list);
  load();
  return h('div', {},
    pageHead('고객 응대 현황', searchBox('고객명·내용·연락처 검색', (v) => { query = v; load(); }), add.trigger),
    add.body, err, stats, body);
}

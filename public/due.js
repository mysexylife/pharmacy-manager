import {
  h, api, won, errorBox, guard, submit, dateField, moneyField, field, badge, formatDate, todayKST, toast, pageHead,
} from './lib.js';
import { addMonths, monthOf } from './dates.js';
import { created } from './undo.js';

// 이번 달 결제 대상: 거래처별 결제 금액만 보여 주고, 눌러야 자세한 계산이 나온다.
export function dueView() {
  const err = errorBox();
  const body = h('div');
  const open = new Set();
  let month = monthOf(todayKST());

  const load = guard(err, async () => {
    const d = await api('GET', `/api/due?month=${month}`);
    body.replaceChildren(...render(d).filter(Boolean));
  });

  const patch = (path, data, message) => guard(err, async () => {
    await api('PATCH', path, data);
    if (message) toast(message);
    await load();
  });

  function render(d) {
    const shift = (n) => { month = monthOf(addMonths(`${month}-01`, n)); load(); };
    const pending = d.pending.returns.length + d.pending.loans.length + d.notes.length;
    const monthNav = h('div', { class: 'monthnav' },
      h('button', { type: 'button', 'aria-label': '이전 달', onclick: () => shift(-1) }, '‹'),
      h('strong', {}, `${month.slice(2).replace('-', '.')}`),
      h('button', { type: 'button', 'aria-label': '다음 달', onclick: () => shift(1) }, '›'));
    return [
      pageHead('결제 대상', monthNav),
      h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('span', {}, '예상 결제금액 합계'), h('b', {}, `${won(d.total)}원`)),
        h('div', { class: 'stat' }, h('span', {}, '처리 중인 반품·차용·메모'), h('b', {}, `${pending}건`)),
        h('div', { class: 'stat' }, h('span', {}, '예상 결제금액 계산'), h('b', {}, d.roundUnit > 1 ? `${won(d.roundUnit)}원 단위 내림` : '내림 없음'),
          h('small', { class: 'hint' }, '회전 개월 수는 제약회사마다 다르게 설정'))),
      pendingCard(d),
      h('div', { class: 'card' }, h('h2', {}, '제약회사별 예상 결제금액'),
        h('div', { class: 'duecols', 'aria-hidden': 'true' }, h('span', {}, '제약회사'), h('span', {}, '예상 결제금액'), h('span', {}, '현재 잔고')),
        ...d.rows.map((r) => dueRow(r, d)),
        h('div', { class: 'duetotal' }, h('span', {}, '합계'), h('b', {}, `${won(d.total)}원`), h('b', { class: 'balcol' }, `${won(d.rows.reduce((s, r) => s + r.balance, 0))}원`))),
    ];
  }

  // 모든 제약회사의 처리 중인 반품과 반환 안 된 차용을 한 목록으로 모은다.
  function pendingCard(d) {
    const { returns, loans } = d.pending;
    const memos = d.notes;
    if (!returns.length && !loans.length && !memos.length) {
      return null; // 처리 중인 것이 없으면 아무것도 보여 주지 않는다
    }
    const rows = [
      ...returns.map((r) => (r.requested
        ? { ...r, item: r.qty ? `${r.item} · ${r.qty}개` : r.item, kind: '반품', detail: '처리 대기', check: null, hint: '처리 완료·금액은 제약회사 장부에서' }
        : { ...r, item: r.qty ? `${r.item} · ${r.qty}개` : r.item, kind: '반품', detail: '요청 전', check: '반품 요청', path: `/api/returns/${r.id}`, data: { requested: true } })),
      ...loans.map((l) => ({ ...l, kind: '차용', detail: `${l.qty}개`, check: '반환 완료', path: `/api/loans/${l.id}`, data: { returned: true } })),
      ...memos.map((n) => ({ ...n, kind: '메모', item: n.body, detail: '', check: '확인 완료', path: `/api/notes/${n.id}`, data: { done: true } })),
    ];
    return h('div', { class: 'card pending' },
      h('h2', {}, `처리 중 ${rows.length}건`),
      h('table', {},
        h('thead', {}, h('tr', {}, ['제약회사', '구분', '날짜', '품목·내용', '금액·개수', ''].map((t) => h('th', {}, t)))),
        h('tbody', {}, rows.map((r) => h('tr', {},
          h('td', { 'data-label': '제약회사' }, r.vendor),
          h('td', { 'data-label': '구분' }, badge(r.kind, r.kind === '반품' ? 'warn' : r.kind === '메모' ? '' : 'info')),
          h('td', { 'data-label': '날짜' }, formatDate(r.date)),
          h('td', { 'data-label': '품목·내용' }, r.item),
          h('td', { class: 'num', 'data-label': '금액·개수' }, r.detail),
          h('td', {}, r.check ? h('label', { class: 'check' },
            h('input', { type: 'checkbox', onchange: patch(r.path, r.data, `${r.check}로 기록했어요`) }), r.check) : h('small', { class: 'muted' }, r.hint ?? '')))))));
  }

  function dueRow(r, d) {
    const isOpen = open.has(r.id);
    const head = h('button', {
      type: 'button', class: 'duehead', 'aria-expanded': String(isOpen),
      onclick: () => { if (open.has(r.id)) open.delete(r.id); else open.add(r.id); load(); },
    },
    h('span', { class: 'dname' }, r.name,
      r.paidMonth > 0 && badge('결제완료', 'done'),
      r.pendingReturns > 0 && badge(`반품 처리 중 ${r.pendingReturns}건`, 'warn'),
      r.openLoans > 0 && badge(`차용 미반환 ${r.openLoans}건`, 'info')),
    h('b', { class: `duecol ${r.due || r.paidMonth ? '' : 'muted'}` },
      r.due ? `${won(r.due)}원` : r.paidMonth > 0 ? `${won(r.paidMonth)}원 결제` : '결제 없음'),
    h('span', { class: `balcol ${r.balance < 0 ? 'neg' : ''}` }, `${won(r.balance)}원`));
    if (!isOpen) return h('div', { class: 'duerow' }, head);

    const notes = d.notes.filter((n) => n.vendor_id === r.id);
    return h('div', { class: 'duerow open' }, head,
      h('div', { class: 'duebody' },
        h('dl', { class: 'facts' },
          h('dt', {}, `${formatDate(r.cutoff)} 잔고 (${r.rotation_months}개월 전 월말)`), h('dd', {}, `${won(r.pool)}원`),
          h('dt', {}, '이후 결제액'), h('dd', {}, `${won(r.paid)}원`),
          h('dt', {}, '이후 반품액'), h('dd', {}, `${won(r.returned)}원`),
          h('dt', {}, '현재 잔고'), h('dd', {}, `${won(r.balance)}원`),
          r.dueExact !== r.due && h('dt', {}, '계산된 금액'),
          r.dueExact !== r.due && h('dd', {}, `${won(r.dueExact)}원 → ${won(r.due)}원 (내림)`)),
        h('label', { class: 'f rotation' }, '결제 회전 개월 수',
          h('input', { type: 'text', inputmode: 'numeric', value: String(r.rotation_months), 'aria-label': `${r.name} 회전 개월 수`,
            onchange: guard(err, async (e) => { await api('PATCH', `/api/vendors/${r.id}`, { rotation_months: e.target.value }); toast('회전 개월 수를 바꿨어요'); await load(); }) })),
        h('form', { class: 'row', onsubmit: submit(err, async (fd) => {
          await created('vendor_entries', `${r.name} 결제`, api('POST', `/api/vendors/${r.id}/entries`, { kind: 'payment', date: fd.get('date'), amount: fd.get('amount'), description: '결제' }));
          toast('결제완료로 기록했어요');
          await load();
        }) },
        dateField('결제 날짜'),
        moneyField('실제 결제액(원)', 'amount', { required: true, value: r.due ? String(r.due) : '' }),
        h('button', { class: 'btn', type: 'submit' }, '결제 기록')),
        h('p', { class: 'muted small' }, '예상 금액과 달라도 실제로 낸 금액을 적으면 그 제약회사 장부에 결제로 기록됩니다.'),
        notes.length > 0 && h('ul', { class: 'notes' }, notes.map((n) => noteItem(n))),
        h('form', { class: 'row', onsubmit: submit(err, async (fd, form) => {
          await api('POST', `/api/vendors/${r.id}/notes`, { body: fd.get('body') });
          form.reset();
          await load();
        }) }, field('특이사항 메모', 'body', { cls: 'wide', required: true, placeholder: '예: 결제 전 잔고 대조 필요' }),
        h('button', { class: 'btn ghost', type: 'submit' }, '메모 추가'))));
  }

  function noteItem(n) {
    return h('li', {}, h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: !!n.done, onchange: patch(`/api/notes/${n.id}`, { done: true }) }), `${formatDate(n.date)} ${n.body}`));
  }

  load();
  return h('div', {}, err, body);
}

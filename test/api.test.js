import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { todayKST, addDays } from '../public/dates.js';

let server, base, db;
let cookie = '';

before(async () => {
  db = openDb(':memory:');
  server = createApp(db);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function raw(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function call(method, path, body) {
  const res = await raw(method, path, body);
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.startsWith('sid=;') ? '' : set.split(';')[0];
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, res };
}

const ok = async (method, path, body, status = 200) => {
  const r = await call(method, path, body);
  assert.equal(r.status, status, `${method} ${path} -> ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};

// ---------------------------------------------------------------- 로그인
test('처음 한 번만 약사 계정을 만들 수 있고, 로그인 없이는 아무것도 못 본다', async () => {
  assert.equal((await ok('GET', '/api/me')).setup, true);
  assert.equal((await call('GET', '/api/vendors')).status, 401);
  assert.equal((await call('POST', '/api/setup', { username: 'boss', password: 'short' })).status, 400); // 10자 미만
  await ok('POST', '/api/setup', { username: 'boss', password: 'long-enough-pass' });
  assert.equal((await call('POST', '/api/setup', { username: 'evil', password: 'long-enough-pass2' })).status, 403);
  await ok('GET', '/api/vendors');
});

test('로그인 유지를 고르면 쿠키가 오래 남고, 안 고르면 브라우저를 닫을 때까지만', async () => {
  const keep = await call('POST', '/api/login', { username: 'boss', password: 'long-enough-pass', remember: true });
  assert.match(keep.res.headers.get('set-cookie'), /Max-Age=\d+/);
  const brief = await call('POST', '/api/login', { username: 'boss', password: 'long-enough-pass' });
  assert.doesNotMatch(brief.res.headers.get('set-cookie'), /Max-Age/);
  assert.equal((await call('POST', '/api/login', { username: 'boss', password: 'wrong' })).status, 401);
});

test('로그인을 여러 번 틀리면 잠시 잠긴다', async () => {
  let last;
  for (let i = 0; i < 9; i += 1) last = await call('POST', '/api/login', { username: 'lockme', password: 'x' });
  assert.equal(last.status, 429);
  cookie = '';
  await ok('POST', '/api/login', { username: 'boss', password: 'long-enough-pass', remember: true });
});

test('비밀번호를 바꾸면 다른 기기의 로그인은 풀린다', async () => {
  const phone = cookie;
  await ok('POST', '/api/login', { username: 'boss', password: 'long-enough-pass', remember: true });
  const pc = cookie;
  await ok('POST', '/api/password', { current: 'long-enough-pass', next: 'another-long-pass' });
  cookie = phone;
  assert.equal((await call('GET', '/api/vendors')).status, 401);
  cookie = pc;
  await ok('GET', '/api/vendors');
  await ok('POST', '/api/password', { current: 'another-long-pass', next: 'long-enough-pass' });
});

// ---------------------------------------------------------------- 제약회사 장부
let vid;
test('제약회사 장부: 날짜는 어떤 방식으로 써도 같고, 누락 내역은 날짜순으로 끼어든다', async () => {
  vid = (await ok('POST', '/api/vendors', { name: '고려제약' }, 201)).id;
  assert.equal((await call('POST', '/api/vendors', { name: '고려제약' })).status, 409);
  await ok('POST', `/api/vendors/${vid}/entries`, { kind: 'purchase', date: '26.03.10', description: '입고A', amount: '1,000' }, 201);
  await ok('POST', `/api/vendors/${vid}/entries`, { kind: 'purchase', date: '2026-03-20', description: '입고C', amount: 3000 }, 201);
  // 나중에 빠뜨린 것을 넣는다
  await ok('POST', `/api/vendors/${vid}/entries`, { kind: 'purchase', date: '26년 3월 15일', description: '입고B', amount: 2000 }, 201);
  const l = await ok('GET', `/api/vendors/${vid}/ledger`);
  assert.deepEqual(l.entries.map((e) => e.description), ['입고C', '입고B', '입고A']); // 최근 것이 위
  assert.deepEqual(l.entries.map((e) => e.balance), [6000, 3000, 1000]);
  assert.equal(l.entries[0].date, '2026-03-20');
  assert.equal((await call('POST', `/api/vendors/${vid}/entries`, { kind: 'purchase', date: '엉터리', description: 'x', amount: 1 })).status, 400);
  assert.equal((await call('POST', `/api/vendors/${vid}/entries`, { kind: 'purchase', date: '26.03.10', description: 'x', amount: 'abc' })).status, 400);
});

test('기간을 줄여 보아도 이전 잔액을 합쳐 잔고가 맞는다', async () => {
  const l = await ok('GET', `/api/vendors/${vid}/ledger?from=26.03.16`);
  assert.equal(l.entries.length, 1);
  assert.equal(l.opening, 3000);
  assert.equal(l.hasEarlier, true);
  assert.equal(l.balance, 6000);
});

test('이번 달 결제 금액 = 6개월 전 월말 잔고 − 이후 결제액 − 이후 반품액', async () => {
  await ok('PUT', '/api/settings', { round_unit: 1 }); // 이 시험에서는 내림 없이 정확한 금액을 본다
  const v = (await ok('POST', '/api/vendors', { name: '결제계산제약' }, 201)).id;
  const add = (kind, date, amount, description) => ok('POST', `/api/vendors/${v}/entries`, { kind, date, amount, description: description ?? (kind === 'purchase' ? '입고' : '') }, 201);
  await add('purchase', '2026-01-10', 6000000);
  await add('purchase', '2026-04-20', 4000000);   // 4월 말 잔고 = 1,000만 원
  await add('payment', '2026-06-05', 5000000);
  await add('payment', '2026-08-10', 2000000);
  await add('purchase', '2026-09-01', 3000000);   // 4월 말 이후 입고는 이번 결제에 포함되지 않는다
  const find = (due) => due.rows.find((r) => r.id === v);

  let due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(due).cutoff, '2026-04-30');
  assert.equal(find(due).pool, 10000000);
  assert.equal(find(due).paid, 7000000);
  assert.equal(find(due).due, 3000000);
  assert.equal(find(due).balance, 6000000);   // 입고 1,300만 − 결제 700만
  assert.equal(find(due).paidMonth, 0);       // 이번 달 결제 없음 → 결제완료 표시 없음

  // 이번 달(10월)에 결제를 기록하면 결제완료로 표시할 금액(paidMonth)이 잡힌다
  const octPay = (await add('payment', '2026-10-05', 2900000, '결제')).id;
  due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(due).paidMonth, 2900000);
  due = await ok('GET', '/api/due?month=2026-09');
  assert.equal(find(due).paidMonth, 0);
  await ok('DELETE', `/api/entries/${octPay}`);   // 아래 계산 검증을 위해 되돌린다

  // 반품: 처리 완료를 체크하기 전에는 계산에 들어가지 않는다
  const ret = (await ok('POST', `/api/vendors/${v}/returns`, { date: '26.07.10', item: '콜로덤에스', qty: 3, amount: 500000 }, 201)).id;
  due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(due).due, 3000000);
  assert.equal(find(due).pendingReturns, 1);
  assert.equal(due.pending.returns.length >= 1, true);

  await ok('PATCH', `/api/returns/${ret}`, { done: true, done_date: '26.07.20' });
  due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(due).returned, 500000);
  assert.equal(find(due).due, 2500000);
  assert.equal(find(due).pendingReturns, 0);
  let ledger = await ok('GET', `/api/vendors/${v}/ledger`);
  const row = ledger.entries.find((e) => e.kind === 'return');
  assert.equal(row.date, '2026-07-20');     // 체크한 날짜로 장부에 들어간다
  assert.equal(row.amount, 500000);
  assert.equal(ledger.balance, 5500000);
  assert.equal(ledger.returns[0].done_date, '2026-07-20');

  // 체크를 풀면 장부에서 빠진다
  await ok('PATCH', `/api/returns/${ret}`, { done: false });
  ledger = await ok('GET', `/api/vendors/${v}/ledger`);
  assert.equal(ledger.entries.some((e) => e.kind === 'return'), false);
  assert.equal(ledger.balance, 6000000);
  await ok('PATCH', `/api/returns/${ret}`, { done: true, done_date: '26.07.20' });

  // 실제 결제액 입력: 예상과 달라도 결제로 기록되어 잔고에 반영된다
  await add('payment', '2026-10-30', 2000000, '결제');
  due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(due).due, 500000);
  await add('payment', '2026-10-31', 900000, '결제');
  due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(due).due, 0); // 마이너스는 0원으로 본다
  assert.equal(due.total >= 0, true);
});

test('반품: 품목명과 수량이 있어야 하고, 처리 완료하면 장부 반품 줄에 수량이 들어간다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '수량반품제약' }, 201)).id;
  assert.equal((await call('POST', `/api/vendors/${v}/returns`, { date: '26.10.01', item: '약' })).status, 400); // 수량 없음
  assert.equal((await call('POST', `/api/vendors/${v}/returns`, { date: '26.10.01', item: '약', qty: 0 })).status, 400);
  assert.equal((await call('POST', `/api/vendors/${v}/returns`, { date: '26.10.01', item: '', qty: 2 })).status, 400); // 품목명 없음
  const ret = (await ok('POST', `/api/vendors/${v}/returns`, { date: '26.10.01', item: '약', qty: 4, amount: 8000 }, 201)).id;
  await ok('PATCH', `/api/returns/${ret}`, { done: true, done_date: '26.10.05' });
  const l = await ok('GET', `/api/vendors/${v}/ledger`);
  assert.equal(l.returns.find((x) => x.id === ret).qty, 4);
  assert.equal(l.entries.find((x) => x.kind === 'return').qty, 4);
});

test('반품: 품목과 수량만 적으면 오늘이 등록일자, 요청 확인 날짜는 체크한 날로 자동 기록', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '등록일자제약' }, 201)).id;
  const ret = (await ok('POST', `/api/vendors/${v}/returns`, { item: '약A', qty: 2 }, 201)).id;
  let r = (await ok('GET', `/api/vendors/${v}/ledger`)).returns.find((x) => x.id === ret);
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  assert.equal(r.date, today);
  assert.equal(r.requested, 0);
  await ok('PATCH', `/api/returns/${ret}`, { requested: true });
  r = (await ok('GET', `/api/vendors/${v}/ledger`)).returns.find((x) => x.id === ret);
  assert.deepEqual([r.requested, r.requested_date], [1, today]);
});

test('반품 2단계: 요청 확인 → 금액을 적고 처리 완료(날짜가 장부 날짜)', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '2단계반품제약' }, 201)).id;
  const ret = (await ok('POST', `/api/vendors/${v}/returns`, { date: '26.11.01', item: '약A', qty: 3 }, 201)).id;
  let l = await ok('GET', `/api/vendors/${v}/ledger`);
  assert.deepEqual([l.returns[0].requested, l.returns[0].done], [0, 0]);
  await ok('PATCH', `/api/returns/${ret}`, { requested: true, requested_date: '26.11.03' });
  l = await ok('GET', `/api/vendors/${v}/ledger`);
  assert.deepEqual([l.returns[0].requested, l.returns[0].requested_date, l.returns[0].done], [1, '2026-11-03', 0]);
  assert.equal(l.entries.some((e) => e.kind === 'return'), false); // 요청만으로는 장부에 들어가지 않는다
  assert.equal((await call('PATCH', `/api/returns/${ret}`, { done: true })).status, 400); // 금액 없이 처리 완료 불가
  await ok('PATCH', `/api/returns/${ret}`, { amount: 30000 });
  await ok('PATCH', `/api/returns/${ret}`, { done: true, done_date: '26.11.15' });
  l = await ok('GET', `/api/vendors/${v}/ledger`);
  const entry = l.entries.find((e) => e.kind === 'return');
  assert.deepEqual([entry.date, entry.amount, entry.qty], ['2026-11-15', 30000, 3]); // 처리 완료 날짜로 장부에
  await ok('PATCH', `/api/returns/${ret}`, { done: false });
  assert.equal((await ok('GET', `/api/vendors/${v}/ledger`)).entries.some((e) => e.kind === 'return'), false);
  // 요청 확인을 건너뛰고 바로 처리 완료해도 된다 (요청 확인 날짜는 비어 있다)
  const skip = (await ok('POST', `/api/vendors/${v}/returns`, { date: '26.11.05', item: '약B', qty: 1, amount: 5000 }, 201)).id;
  await ok('PATCH', `/api/returns/${skip}`, { done: true, done_date: '26.11.06' });
  const row = (await ok('GET', `/api/vendors/${v}/ledger`)).returns.find((x) => x.id === skip);
  assert.deepEqual([row.requested, row.requested_date, row.done, row.done_date], [0, null, 1, '2026-11-06']);
});

test('반품: 금액이 없으면 처리 완료를 체크할 수 없고, 완료된 반품을 고치면 장부 줄도 바뀐다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '반품규칙제약' }, 201)).id;
  const ret = (await ok('POST', `/api/vendors/${v}/returns`, { date: '26.10.01', item: '약', qty: 1 }, 201)).id;
  assert.equal((await call('PATCH', `/api/returns/${ret}`, { done: true })).status, 400);
  await ok('PATCH', `/api/returns/${ret}`, { amount: 12000 });
  await ok('PATCH', `/api/returns/${ret}`, { done: true });
  // 처리 완료된 반품도 고칠 수 있고, 장부의 반품 줄이 함께 바뀐다
  await ok('PATCH', `/api/returns/${ret}`, { amount: 99, item: '고친약', qty: 7 });
  const row = (await ok('GET', `/api/vendors/${v}/ledger`)).entries.find((e) => e.return_id === ret);
  assert.deepEqual([row.amount, row.description, row.qty], [99, '고친약', 7]);
  assert.equal((await call('PATCH', `/api/returns/${ret}`, { amount: 0 })).status, 400); // 완료된 반품은 금액이 있어야 한다
  const led = await ok('GET', `/api/vendors/${v}/ledger`);
  const entry = led.entries.find((e) => e.kind === 'return');
  assert.equal((await call('DELETE', `/api/entries/${entry.id}`)).status, 400); // 반품 칸에서만 처리
});

test('차용: 반환 안 된 것은 모아 보이고, 반환하면 날짜가 기록된다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '차용제약' }, 201)).id;
  const loan = (await ok('POST', `/api/vendors/${v}/loans`, { date: '26.10.20', item: '타이레놀', qty: 3 }, 201)).id;
  let due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(due.rows.find((r) => r.id === v).openLoans, 1);
  assert.equal(due.pending.loans.some((l) => l.id === loan && l.vendor === '차용제약' && l.qty === 3), true);
  await ok('PATCH', `/api/loans/${loan}`, { returned: true, returned_date: '26.10.25' });
  due = await ok('GET', '/api/due?month=2026-10');
  assert.equal(due.rows.find((r) => r.id === v).openLoans, 0);
  const led = await ok('GET', `/api/vendors/${v}/ledger`);
  assert.equal(led.loans[0].returned_date, '2026-10-25');
});

test('특이사항 메모는 장부와 결제 대상 화면에서 같은 데이터로 보인다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '메모제약' }, 201)).id;
  const note = (await ok('POST', `/api/vendors/${v}/notes`, { body: '제약사 잔고와 대조' }, 201)).id;
  assert.equal((await ok('GET', '/api/due')).notes.some((n) => n.id === note), true);
  assert.match((await ok('GET', '/api/due')).notes.find((n) => n.id === note).date, /^\d{4}-\d\d-\d\d$/);
  await ok('PATCH', `/api/notes/${note}`, { done: true });
  assert.equal((await ok('GET', '/api/due')).notes.some((n) => n.id === note), false);
  assert.equal((await ok('GET', `/api/vendors/${v}/ledger`)).notes[0].done, 1);
});

test('거래처를 비활성화하면 결제 대상에서 빠진다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '비활성제약' }, 201)).id;
  assert.equal((await ok('GET', '/api/due')).rows.some((r) => r.id === v), true);
  await ok('PATCH', `/api/vendors/${v}`, { active: false });
  assert.equal((await ok('GET', '/api/due')).rows.some((r) => r.id === v), false);
  assert.equal('car_numbers' in (await ok('GET', `/api/vendors/${v}/ledger`)).vendor, false); // 차량번호 기능은 없다
});

test('제약회사마다 회전 개월 수가 다르고, 결제 금액은 10만원 단위로 내림한다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '회전제약' }, 201)).id;
  const add = (kind, date, amount, description) => ok('POST', `/api/vendors/${v}/entries`, { kind, date, amount, description: description ?? (kind === 'purchase' ? '입고' : '') }, 201);
  await add('purchase', '2026-03-10', 1234567);   // 3월 말 잔고
  await add('purchase', '2026-05-10', 2000000);   // 5월 말 잔고
  await add('payment', '2026-06-20', 100000);
  const find = (d) => d.rows.find((r) => r.id === v);
  await ok('PUT', '/api/settings', { round_unit: 1 });
  let d = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(d).rotation_months, 6);
  assert.equal(find(d).cutoff, '2026-04-30');
  assert.equal(find(d).pool, 1234567);            // 6개월: 4월 말 잔고
  assert.equal(find(d).due, 1234567 - 100000);
  // 이 제약회사는 5개월 회전: 5월 말 잔고가 기준
  await ok('PATCH', `/api/vendors/${v}`, { rotation_months: 5 });
  d = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(d).cutoff, '2026-05-31');
  assert.equal(find(d).pool, 3234567);
  assert.equal(find(d).due, 3234567 - 100000);
  assert.equal((await call('PATCH', `/api/vendors/${v}`, { rotation_months: 0 })).status, 400);
  assert.equal((await call('PATCH', `/api/vendors/${v}`, { rotation_months: 99 })).status, 400);
  // 10만원 단위 내림 (기본값)
  await ok('PUT', '/api/settings', { round_unit: 100000 });
  d = await ok('GET', '/api/due?month=2026-10');
  assert.equal(find(d).dueExact, 3134567);
  assert.equal(find(d).due, 3100000);
  assert.equal(d.roundUnit, 100000);
  assert.equal(d.total % 100000, 0);
  // 설정에서 내림을 끌 수 있다
  await ok('PUT', '/api/settings', { round_unit: 0 });
  assert.equal(find(await ok('GET', '/api/due?month=2026-10')).due, 3134567);
  await ok('PUT', '/api/settings', { round_unit: 100000 });
  assert.equal((await ok('GET', '/api/vendors')).find((x) => x.id === v).rotation_months, 5);
});

test('제약회사 목록은 가나다순', async () => {
  for (const name of ['하정렬', '가정렬', '나정렬']) await ok('POST', '/api/vendors', { name }, 201);
  const pick = (list) => list.map((x) => x.name).filter((n) => ['하정렬', '가정렬', '나정렬'].includes(n));
  assert.deepEqual(pick(await ok('GET', '/api/vendors')), ['가정렬', '나정렬', '하정렬']);
  assert.deepEqual(pick((await ok('GET', '/api/due')).rows), ['가정렬', '나정렬', '하정렬']);
});

test('장부를 모두 지우고 가져오기는 비밀번호와 확인 글자가 맞아야 한다', async () => {
  const before = (await ok('GET', '/api/vendors')).length;
  assert.equal((await call('POST', '/api/import/commit', { files: ['x'], reset: true, password: '틀린비밀번호', confirm: '초기화' })).status, 400);
  assert.equal((await call('POST', '/api/import/commit', { files: ['x'], reset: true, password: 'long-enough-pass', confirm: '' })).status, 400);
  assert.equal((await ok('GET', '/api/vendors')).length, before); // 아무것도 지워지지 않았다
});

test('제약회사 장부: 입고에 수량을 적고 고칠 수 있다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '수량제약' }, 201)).id;
  const e = (await ok('POST', `/api/vendors/${v}/entries`, { kind: 'purchase', date: '26.11.01', description: '약A', amount: 1000, qty: '12' }, 201)).id;
  await ok('POST', `/api/vendors/${v}/entries`, { kind: 'payment', date: '26.11.02', description: '결제', amount: 500 }, 201);
  let l = await ok('GET', `/api/vendors/${v}/ledger`);
  assert.deepEqual(l.entries.map((x) => [x.description, x.qty]).sort(), [['결제', null], ['약A', 12]]);
  await ok('PATCH', `/api/entries/${e}`, { qty: 20 });
  l = await ok('GET', `/api/vendors/${v}/ledger`);
  assert.equal(l.entries.find((x) => x.id === e).qty, 20);
  assert.equal((await call('POST', `/api/vendors/${v}/entries`, { kind: 'purchase', date: '26.11.01', description: 'x', amount: 1, qty: 'abc' })).status, 400);
});

// ---------------------------------------------------------------- 병원 외상
test('병원 단가표는 이름순(가나다)으로 나온다', async () => {
  for (const name of ['타이레놀', '가스활명수', '나오덤']) await ok('POST', '/api/hospital-products', { name, price: 1000 }, 201);
  const list = await ok('GET', '/api/hospital-products');
  const names = list.map((x) => x.name).filter((n) => ['타이레놀', '가스활명수', '나오덤'].includes(n));
  assert.deepEqual(names, ['가스활명수', '나오덤', '타이레놀']);
});

test('병원 외상: 처방조제약은 직접 입력한 할인액만큼 할인, 일반의약품은 단가표 × 수량, 단가가 바뀌어도 과거는 그대로', async () => {
  const h = (await ok('POST', '/api/hospitals', { name: '한사랑병원' }, 201)).id;
  const p = (await ok('POST', '/api/hospital-products', { name: '메디폼대', price: 24000 }, 201)).id;
  const rx = await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'rx', date: '26.10.01', item: '홍길동', original: '30,000', discount: '5,000' }, 201);
  assert.equal(rx.billed, 25000);
  const otc = await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'otc', date: '26.10.02', product_id: p, qty: 2 }, 201);
  assert.equal(otc.billed, 48000);
  await ok('PATCH', `/api/hospital-products/${p}`, { price: 30000 }); // 정가가 바뀐다
  const manual = await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'otc', date: '26.10.03', item: '단가표에 없는 약', billed: 7000 }, 201);
  assert.equal(manual.billed, 7000);
  await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'payment', date: '26.10.05', paid: 50000 }, 201);
  const l = await ok('GET', `/api/hospitals/${h}/ledger`);
  assert.equal(l.balance, 25000 + 48000 + 7000 - 50000);
  const otcRow = l.entries.find((e) => e.kind === 'otc' && e.qty === 2);
  assert.equal(otcRow.billed, 48000); // 단가표를 바꿔도 입력 당시 금액
  const rxRow = l.entries.find((e) => e.kind === 'rx');
  assert.equal(rxRow.original, 30000);
  assert.equal(rxRow.discount, 5000);
  assert.equal((await call('POST', `/api/hospitals/${h}/entries`, { kind: 'rx', date: '26.10.01', item: 'a', original: 1000, discount: 5000 })).status, 400);

  const recent = await ok('GET', `/api/hospitals/${h}/ledger?from=26.10.04`);
  assert.equal(recent.entries.length, 1);
  assert.equal(recent.opening, 80000);
  assert.equal(recent.balance, 30000);
});

test('처방조제약: 자동 할인은 없고, 할인액을 비우면 원래 금액 그대로 외상이 된다', async () => {
  const h = (await ok('POST', '/api/hospitals', { name: '자동할인없음병원' }, 201)).id;
  const none = await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'rx', date: '26.10.01', item: '김', original: 10000 }, 201);
  assert.equal(none.billed, 10000);
  const blank = await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'rx', date: '26.10.02', item: '이', original: 10000, discount: '' }, 201);
  assert.equal(blank.billed, 10000);
  const manual = await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'rx', date: '26.10.03', item: '박', original: 10000, discount: 2500 }, 201);
  assert.equal(manual.billed, 7500);
  const rows = (await ok('GET', `/api/hospitals/${h}/ledger`)).entries;
  assert.deepEqual(rows.map((r) => r.discount).sort(), [0, 0, 2500]); // 할인액은 입력한 값 그대로 기록된다
  assert.equal('rx_discount' in (await ok('GET', '/api/settings')), false); // 자동 할인 설정은 없다
});

test('병원: 미리 가져간 조제약을 기록하고, 처방전이 들어오면 확인 체크한다', async () => {
  const h = (await ok('GET', '/api/hospitals'))[0]?.id ?? (await ok('POST', '/api/hospitals', { name: '한사랑의원' }, 201)).id;
  const a = (await ok('POST', `/api/hospitals/${h}/advances`, { date: '26.11.18', item: '타이레놀', qty: 5 }, 201)).id;
  let l = await ok('GET', `/api/hospitals/${h}/ledger`);
  assert.deepEqual(l.advances.filter((x) => x.id === a).map((x) => [x.item, x.qty, x.done]), [['타이레놀', 5, 0]]);
  await ok('PATCH', `/api/advances/${a}`, { done: true });
  l = await ok('GET', `/api/hospitals/${h}/ledger`);
  const row = l.advances.find((x) => x.id === a);
  assert.equal(row.done, 1);
  assert.ok(row.done_date);
  await ok('PATCH', `/api/advances/${a}`, { done: false });
  await ok('DELETE', `/api/advances/${a}`);
  assert.equal((await ok('GET', `/api/hospitals/${h}/ledger`)).advances.some((x) => x.id === a), false);
  await ok('POST', '/api/trash/restore', { table: 'hospital_advances', id: a }); // 휴지통에서 되살릴 수 있다
  assert.equal((await ok('GET', `/api/hospitals/${h}/ledger`)).advances.some((x) => x.id === a), true);
  assert.equal((await call('POST', `/api/hospitals/${h}/advances`, { date: '26.11.18', item: '' })).status, 400);
});

test('병원 외상 줄 고치기: 종류에 맞는 칸만, 처방조제약은 외상액이 다시 계산된다', async () => {
  const h = (await ok('GET', '/api/hospitals'))[0]?.id ?? (await ok('POST', '/api/hospitals', { name: '한사랑의원' }, 201)).id;
  const rx = (await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'rx', date: '26.11.01', item: '고침시험', original: 61600, discount: 5000 }, 201)).id;
  const otc = (await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'otc', date: '26.11.01', item: '파스', billed: 4000, qty: 1 }, 201)).id;
  const pay = (await ok('POST', `/api/hospitals/${h}/entries`, { kind: 'payment', date: '26.11.02', item: '결제', paid: 10000 }, 201)).id;
  const get = async (id) => (await ok('GET', `/api/hospitals/${h}/ledger`)).entries.find((e) => e.id === id);
  await ok('PATCH', `/api/hospital-entries/${rx}`, { original: 70000 });
  assert.deepEqual([(await get(rx)).original, (await get(rx)).discount, (await get(rx)).billed], [70000, 5000, 65000]);
  await ok('PATCH', `/api/hospital-entries/${rx}`, { discount: 10000, item: '고친이름', date: '26.11.05' });
  const r = await get(rx);
  assert.deepEqual([r.discount, r.billed, r.item, r.date], [10000, 60000, '고친이름', '2026-11-05']);
  assert.equal((await call('PATCH', `/api/hospital-entries/${rx}`, { discount: 99999999 })).status, 400); // 할인이 판매금액보다 큼
  await ok('PATCH', `/api/hospital-entries/${rx}`, { billed: 55000 }); // 처방조제약의 외상액을 고치면 할인액이 바뀐다
  assert.deepEqual([(await get(rx)).discount, (await get(rx)).billed], [15000, 55000]);
  assert.equal((await call('PATCH', `/api/hospital-entries/${rx}`, { billed: 999999 })).status, 400);
  await ok('PATCH', `/api/hospital-entries/${otc}`, { billed: 4500, qty: 3 });
  assert.deepEqual([(await get(otc)).billed, (await get(otc)).qty], [4500, 3]);
  assert.equal((await call('PATCH', `/api/hospital-entries/${otc}`, { paid: 1 })).status, 400);
  await ok('PATCH', `/api/hospital-entries/${pay}`, { paid: 12000 });
  assert.equal((await get(pay)).paid, 12000);
});

test('환자 외상: 날짜·이름·주민번호도 고칠 수 있다', async () => {
  const c = (await ok('POST', '/api/credits', { date: '26.11.01', name: '고침환자', amount: 1000 }, 201)).id;
  await ok('PATCH', `/api/credits/${c}`, { date: '26.10.20', name: '이름고침', rrn_front: '900101', content: '약' });
  const item = (await ok('GET', '/api/credits?status=all')).items.find((x) => x.id === c);
  assert.deepEqual([item.date, item.name, item.rrn_front, item.content], ['2026-10-20', '이름고침', '900101', '약']);
  assert.equal((await call('PATCH', `/api/credits/${c}`, { rrn_front: '12' })).status, 400);
  assert.equal((await call('PATCH', `/api/credits/${c}`, { name: '' })).status, 400);
  await ok('DELETE', `/api/credits/${c}`); // 다른 시험의 건수에 영향이 없도록 지운다
});

// ---------------------------------------------------------------- 환자 외상
test('환자 외상: 한 줄이 한 건이고 오래된 순서, 연체(30일) 표시, 완불은 따로 관리', async () => {
  const today = todayKST();
  const mk = (body) => ok('POST', '/api/credits', { rrn_front: '900101', ...body }, 201);
  await mk({ date: addDays(today, -2), name: '홍길동', amount: 4700 });
  await mk({ date: addDays(today, -40), name: '연체환자', rrn_front: '800202', phone: '010-1111-2222', amount: 10000, content: '처방약' });
  await mk({ date: addDays(today, -5), name: '홍길동', amount: 5300, content: '처방약 + 쿨링시트' });
  await mk({ date: addDays(today, -1), name: '홍길동', rrn_front: '911111', amount: 1000 }); // 동명이인

  const r = await ok('GET', '/api/credits');
  assert.deepEqual(r.items.map((i) => i.date), [...r.items.map((i) => i.date)].sort()); // 오래된 순서
  assert.equal(r.items[0].name, '연체환자');
  assert.equal(r.items[0].overdue, true);
  assert.equal(r.items.length, 4);                      // 환자별로 묶지 않는다
  assert.equal('groups' in r, false);
  assert.equal(r.overdueCount, 1);
  assert.equal(r.totalOpen, 21000);
  assert.equal(r.openCount, 4);

  // 환자 이름으로 전체 목록(완불 포함)을 본다. 동명이인은 주민번호 앞자리로 가린다.
  const hong = (await ok('GET', '/api/credits?status=all&q=홍길동')).items;
  assert.equal(hong.length, 3);
  assert.equal(hong.filter((i) => i.rrn_front === '900101').length, 2);

  // 완불 처리하면 미완불에서 빠지고 완불 내역으로 간다
  const target = r.items.find((i) => i.name === '연체환자');
  await ok('PATCH', `/api/credits/${target.id}`, { memo_done: true });
  await ok('PATCH', `/api/credits/${target.id}`, { paid: true });
  const after = await ok('GET', '/api/credits');
  assert.equal(after.items.some((i) => i.id === target.id), false);
  assert.equal(after.openCount, 3);
  assert.equal(after.overdueCount, 0);
  const paid = await ok('GET', '/api/credits?status=paid');
  assert.deepEqual(paid.items.map((i) => i.id), [target.id]);
  assert.equal(paid.items[0].paid_date, today);
  assert.equal(paid.items[0].memo_done, 1);
  assert.equal((await ok('GET', '/api/credits?status=all')).items.length, 4);
  assert.equal((await ok('GET', '/api/credits?q=길동')).items.every((i) => i.name === '홍길동'), true);
  assert.equal((await ok('GET', '/api/credits?status=paid&q=길동')).items.length, 0);

  // 체크를 풀면 다시 미완불로 돌아온다
  await ok('PATCH', `/api/credits/${target.id}`, { paid: false });
  assert.equal((await ok('GET', '/api/credits')).openCount, 4);
});

test('환자 외상 입력 검사: 주민번호 6자리, 연락처 형식, 일부 납부는 금액 수정', async () => {
  const bad = (b) => call('POST', '/api/credits', { date: '26.10.01', name: '가', amount: 1000, ...b });
  assert.equal((await bad({ rrn_front: '12' })).status, 400);
  assert.equal((await bad({ phone: 'abc' })).status, 400);
  assert.equal((await bad({ amount: 0 })).status, 400);
  const id = (await ok('POST', '/api/credits', { date: '26.10.01', name: '부분납부', amount: 50000 }, 201)).id;
  await ok('PATCH', `/api/credits/${id}`, { amount: 30000, note: '2만원 납부' });
  const row = (await ok('GET', '/api/credits?status=all')).items.find((i) => i.id === id);
  assert.equal(row.amount, 30000);
  assert.equal(row.note, '2만원 납부');
});

// ---------------------------------------------------------------- 휴지통 · 백업 · 내보내기
test('삭제하면 휴지통으로 가고 되살릴 수 있다. 완료된 반품을 지우면 장부의 반품 줄도 함께 빠진다', async () => {
  const v = (await ok('POST', '/api/vendors', { name: '휴지통제약' }, 201)).id;
  const e = (await ok('POST', `/api/vendors/${v}/entries`, { kind: 'purchase', date: '26.10.01', description: '입고', amount: 1000 }, 201)).id;
  await ok('DELETE', `/api/entries/${e}`);
  assert.equal((await ok('GET', `/api/vendors/${v}/ledger`)).entries.length, 0);
  let trash = await ok('GET', '/api/trash');
  assert.equal(trash.some((t) => t.table === 'vendor_entries' && t.id === e), true);
  await ok('POST', '/api/trash/restore', { table: 'vendor_entries', id: e });
  assert.equal((await ok('GET', `/api/vendors/${v}/ledger`)).balance, 1000);

  const ret = (await ok('POST', `/api/vendors/${v}/returns`, { date: '26.10.02', item: '반품약', qty: 2, amount: 400 }, 201)).id;
  await ok('PATCH', `/api/returns/${ret}`, { done: true });
  assert.equal((await ok('GET', `/api/vendors/${v}/ledger`)).balance, 600);
  await ok('DELETE', `/api/returns/${ret}`);
  assert.equal((await ok('GET', `/api/vendors/${v}/ledger`)).balance, 1000);   // 반품 줄도 빠진다
  trash = await ok('GET', '/api/trash');
  assert.equal(trash.some((t) => t.table === 'vendor_entries' && t.label.includes('반품약')), false); // 연결된 줄은 따로 안 보인다
  await ok('POST', '/api/trash/restore', { table: 'vendor_returns', id: ret });
  assert.equal((await ok('GET', `/api/vendors/${v}/ledger`)).balance, 600);   // 함께 돌아온다

  assert.equal((await call('POST', '/api/trash/restore', { table: 'users', id: 1 })).status, 400);
});

test('30일이 지난 휴지통 내역은 비워진다', async () => {
  const id = (await ok('POST', '/api/credits', { date: '26.10.01', name: '오래된삭제', amount: 100 }, 201)).id;
  await ok('DELETE', `/api/credits/${id}`);
  db.prepare('UPDATE credits SET deleted_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', id);
  const second = createApp(db); // 시작할 때 비운다
  second.close();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM credits WHERE id = ?').get(id).n, 0);
});

test('백업 파일과 엑셀(CSV) 내보내기', async () => {
  const bk = await raw('GET', '/api/backup');
  assert.equal(bk.status, 200);
  const buf = Buffer.from(await bk.arrayBuffer());
  assert.equal(buf.subarray(0, 15).toString(), 'SQLite format 3');

  await ok('POST', '/api/credits', { date: '26.10.01', name: '=수식환자', amount: 100 }, 201);
  const c = await raw('GET', '/api/export/credits.csv');
  const bytes = Buffer.from(await c.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]); // 엑셀에서 한글이 깨지지 않게
  const text = bytes.toString('utf8');
  assert.match(text, /'=수식환자/);                      // 수식으로 실행되지 않게
  assert.equal((await raw('GET', '/api/export/vendors.csv')).status, 200);
  assert.equal((await raw('GET', '/api/export/hospitals.csv')).status, 200);
});

test('글꼴과 아이콘 파일은 로그인 없이 받을 수 있고, 형식과 보관 설정이 맞다', async () => {
  cookie = '';
  const font = await raw('GET', '/fonts/Pretendard-Regular.subset.woff2');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.match(font.headers.get('cache-control'), /max-age=31536000/);
  const buf = Buffer.from(await font.arrayBuffer());
  assert.equal(buf.subarray(0, 4).toString(), 'wOF2'); // 진짜 woff2 파일
  assert.equal((await raw('GET', '/favicon.svg')).status, 200);
  assert.equal((await raw('GET', '/fonts/../src/db.js')).status, 404); // 폴더 밖은 막는다
  await ok('POST', '/api/login', { username: 'boss', password: 'long-enough-pass', remember: true });
});

test('고객 응대: 부작용·환불·예약·제품 주문 기록, 완료와 되돌리기', async () => {
  const today = todayKST();
  const se = (await ok('POST', '/api/cs', { date: today, category: 'side_effect', name: '김부작', phone: '010-1111-2222', content: '두통약 복용 후 두드러기' }, 201)).id;
  const cal = (await ok('POST', '/api/cs', { date: '26.11.01', category: 'reservation', name: '이달력', content: '2027 달력 1부', due_date: '26.12.20' }, 201)).id;
  await call('POST', '/api/cs', { date: today, category: 'nope', name: 'x' }).then((r) => assert.equal(r.status, 400)); // 없는 종류
  await call('POST', '/api/cs', { date: today, category: 'refund', name: '' }).then((r) => assert.equal(r.status, 400)); // 이름 필수

  let d = await ok('GET', '/api/cs');
  assert.equal(d.counts.open, 2);
  assert.equal(d.counts.side_effect, 1);
  assert.equal(d.counts.reservation, 1);
  assert.equal(d.items[0].id, cal);                 // 약속 날짜가 있는 건이 먼저
  assert.equal((await ok('GET', '/api/cs?category=refund')).items.length, 0);
  assert.equal((await ok('GET', '/api/cs?q=달력')).items.length, 1);

  // 완료하면 완료 내역으로 가고, 되돌리면 다시 처리 중이 된다
  await ok('PATCH', `/api/cs/${se}`, { done: true, result: '병원 안내, 환불 완료' });
  assert.equal((await ok('GET', '/api/cs')).counts.open, 1);
  assert.equal((await ok('GET', '/api/cs?status=done')).items[0].result, '병원 안내, 환불 완료');
  await ok('PATCH', `/api/cs/${se}`, { done: false });
  assert.equal((await ok('GET', '/api/cs')).counts.open, 2);
  await ok('PATCH', `/api/cs/${se}`, { done: true });

  // 생년월일: 6자리·8자리 숫자만 받고, 점·하이픈은 지우고 저장한다
  const bd = (await ok('POST', '/api/cs', { date: today, category: 'other', name: '생일', birth: '90.03.15', content: '생년월일 시험' }, 201)).id;
  assert.equal((await ok('GET', '/api/cs?q=900315')).items.find((i) => i.id === bd).birth, '900315');
  await ok('PATCH', `/api/cs/${bd}`, { birth: '1990-03-16' });
  assert.equal((await ok('GET', '/api/cs?q=19900316')).items[0].birth, '19900316');
  await ok('PATCH', `/api/cs/${bd}`, { birth: '' }); // 지울 수 있다
  assert.equal((await ok('GET', '/api/cs?q=생년월일')).items[0].birth, '');
  for (const bad of ['12345', '901315', '900332', '18900315', '9003155']) {
    assert.equal((await call('PATCH', `/api/cs/${bd}`, { birth: bad })).status, 400, bad);
  }
  await ok('DELETE', `/api/cs/${bd}`);

  // 전체 보기: 처리 중이 먼저, 완료는 뒤에
  d = await ok('GET', '/api/cs?status=all');
  assert.deepEqual(d.items.map((i) => i.done), [0, 1]);
  assert.equal((await ok('GET', '/api/cs?status=all&category=side_effect')).items.length, 1);

  // 연도별 보기: 접수일 기준
  const old = (await ok('POST', '/api/cs', { date: '2025-03-02', category: 'other', name: '오래전', content: '작년 문의' }, 201)).id;
  d = await ok('GET', '/api/cs?status=all&year=2025');
  assert.deepEqual(d.items.map((i) => i.id), [old]);
  assert.equal(d.years[0] >= '2026', true);
  assert.equal(d.years.includes('2025'), true);
  assert.equal((await ok('GET', `/api/cs?status=all&year=${today.slice(0, 4)}`)).items.some((i) => i.id === old), false);
  assert.equal((await call('GET', '/api/cs?year=abc')).status, 400);
  await ok('DELETE', `/api/cs/${old}`);

  // 제품 주문 부탁도 같은 방식으로 기록한다
  const ord = (await ok('POST', '/api/cs', { date: today, category: 'order', name: '박주문', content: '○○연고 2개', due_date: addDays(today, 3) }, 201)).id;
  d = await ok('GET', '/api/cs?category=order');
  assert.deepEqual(d.items.map((i) => i.id), [ord]);
  assert.equal(d.counts.order, 1);
  await ok('PATCH', `/api/cs/${ord}`, { done: true });
  assert.equal((await ok('GET', '/api/cs')).counts.order, 0);

  // 삭제하면 휴지통에서 되살릴 수 있다
  await ok('DELETE', `/api/cs/${se}`);
  assert.equal((await ok('GET', '/api/trash')).some((t) => t.table === 'cs_cases' && t.id === se), true);
  await ok('POST', '/api/trash/restore', { table: 'cs_cases', id: se });
  assert.equal((await ok('GET', '/api/cs?status=done')).items.some((i) => i.id === se), true);
});

test('로그아웃하면 다시 로그인해야 한다', async () => {
  await ok('POST', '/api/logout', {});
  assert.equal((await call('GET', '/api/vendors')).status, 401);
});

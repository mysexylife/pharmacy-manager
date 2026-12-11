import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.js';
import { dailyBackup, backupStatus, KEEP } from '../src/backup.js';
import { createApp } from '../src/server.js';

const TOKEN = 'a'.repeat(40);

test('서버 안 자동 백업: 하루 한 번만 만들고, 최근 것만 남기며, 열어 보면 데이터가 들어 있다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-'));
  const db = openDb(':memory:');
  db.prepare("INSERT INTO vendors (name) VALUES ('백업제약')").run();
  assert.equal(dailyBackup(db, dir, '2026-12-01').made, true);
  assert.equal(dailyBackup(db, dir, '2026-12-01').made, false); // 같은 날 또 만들지 않는다
  const copy = new DatabaseSync(join(dir, 'pharmacy-2026-12-01.db'));
  assert.equal(copy.prepare('SELECT name FROM vendors').get().name, '백업제약');
  copy.close();

  writeFileSync(join(dir, 'before-reset-x.db'), 'keep me'); // 다른 이름의 파일은 건드리지 않는다
  for (let d = 2; d <= 25; d += 1) dailyBackup(db, dir, `2026-12-${String(d).padStart(2, '0')}`);
  const names = readdirSync(dir).filter((n) => n.startsWith('pharmacy-'));
  assert.equal(names.length, KEEP);
  assert.equal(names[0], 'pharmacy-2026-12-12.db'); // 가장 오래된 것부터 지워진다
  assert.equal(existsSync(join(dir, 'before-reset-x.db')), true);
  assert.deepEqual(backupStatus(dir), { count: KEEP, keep: KEEP, latest: '2026-12-25' });
});

async function withApp(options, fn) {
  const db = openDb(':memory:');
  const server = createApp(db, options);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base, db); } finally { server.close(); }
}

test('외부 백업 주소: 비밀값이 맞을 때만 열리고, 비밀값이 없으면 아예 닫혀 있다', async () => {
  await withApp({ backupToken: TOKEN }, async (base) => {
    assert.equal((await fetch(`${base}/api/backup/export`)).status, 401);
    assert.equal((await fetch(`${base}/api/backup/export`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    const res = await fetch(`${base}/api/backup/export`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(0, 15).toString(), 'SQLite format 3'); // 진짜 DB 파일
    // 로그인이 필요한 다른 주소는 이 비밀값으로 열리지 않는다
    assert.equal((await fetch(`${base}/api/vendors`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 401);
  });
  await withApp({}, async (base) => {
    assert.equal((await fetch(`${base}/api/backup/export`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);
  });
  await withApp({ backupToken: 'too-short' }, async (base) => { // 짧은 비밀값은 쓰지 않는다
    assert.equal((await fetch(`${base}/api/backup/export`, { headers: { Authorization: 'Bearer too-short' } })).status, 404);
  });
});

test('외부 백업 주소: 틀린 시도를 계속하면 잠시 막힌다', async () => {
  await withApp({ backupToken: TOKEN }, async (base) => {
    let last;
    for (let i = 0; i < 9; i += 1) last = await fetch(`${base}/api/backup/export`, { headers: { Authorization: `Bearer nope${i}` } });
    assert.equal(last.status, 429);
    // 맞는 비밀값은 막히지 않는다
    assert.equal((await fetch(`${base}/api/backup/export`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200);
  });
});

test('서버가 시작하면 오늘 백업을 만들고, 설정 화면용 현황에 보인다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-'));
  await withApp({ backupDir: dir, backupToken: TOKEN }, async (base, db) => {
    assert.equal(backupStatus(dir).count, 1);
    // 로그인 없이는 현황을 볼 수 없다
    assert.equal((await fetch(`${base}/api/backup/status`)).status, 401);
    await fetch(`${base}/api/backup/export`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.export'").get().n, 1);
  });
});

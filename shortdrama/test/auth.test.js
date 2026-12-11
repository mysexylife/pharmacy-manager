import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SHORTDRAMA_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-auth-'));
const { createApp, assertSafeBind } = await import('../src/server.js');

test('localhost 밖으로 열려면 비밀번호가 필수', () => {
  assert.throws(() => assertSafeBind('0.0.0.0', ''), /APP_PASSWORD/);
  assert.throws(() => assertSafeBind('0.0.0.0', 'short'), /8자/);
  assert.doesNotThrow(() => assertSafeBind('0.0.0.0', 'long-enough-pw'));
  assert.doesNotThrow(() => assertSafeBind('127.0.0.1', ''));
});

test('비밀번호 로그인: 미인증 차단, 오답 거부, 정답 시 세션 쿠키로 접근, 로그아웃', async () => {
  const app = createApp({ password: 'correct-horse-battery' });
  await app.listen(0, 0);
  const M = `http://127.0.0.1:${app.ports.main}`;
  try {
    assert.equal((await fetch(M + '/api/state')).status, 401);
    assert.equal((await fetch(M + '/files/library/x.png')).status, 401);
    const home = await fetch(M + '/', { redirect: 'manual' });
    assert.equal(home.status, 303); assert.equal(home.headers.get('location'), '/login');
    const post = (pw) => fetch(M + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=' + encodeURIComponent(pw) });
    assert.equal((await post('wrong')).status, 401);
    const ok = await post('correct-horse-battery');
    assert.equal(ok.status, 303);
    const cookie = ok.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
    const c = cookie.split(';')[0];
    assert.equal((await fetch(M + '/api/state', { headers: { Cookie: c } })).status, 200);
    assert.equal((await fetch(M + '/api/state', { headers: { Cookie: 'sd_session=' + 'a'.repeat(64) } })).status, 401);
    // 로그인 상태여도 다른 출처의 쓰기 요청은 차단
    assert.equal((await fetch(M + '/api/projects', { method: 'POST', headers: { Cookie: c, Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    await fetch(M + '/logout', { headers: { Cookie: c }, redirect: 'manual' });
    assert.equal((await fetch(M + '/api/state', { headers: { Cookie: c } })).status, 401);
    // 오답 반복 시 잠김
    for (let i = 0; i < 5; i++) await post('bad' + i);
    assert.equal((await post('correct-horse-battery')).status, 429);
  } finally { app.close(); }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// `node src/server.js` (npm start) 가 실제로 서버를 띄우는지 확인한다.
test('npm start 와 같은 방식(상대 경로)으로 실행하면 서버가 뜬다', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-start-'));
  const root = path.join(import.meta.dirname, '..');
  const child = spawn(process.execPath, ['src/server.js'], { cwd: root, env: { ...process.env, PORT: '48123', SHORTDRAMA_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
  try {
    for (let i = 0; i < 50 && !out.includes('localhost:48123'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(out, /http:\/\/localhost:48123/, '시작 메시지 없음: ' + out);
    assert.equal((await fetch('http://127.0.0.1:48123/api/state')).status, 200);
  } finally { child.kill(); }
});

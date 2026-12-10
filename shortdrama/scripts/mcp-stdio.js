#!/usr/bin/env node
// Claude Desktop 로컬 설정용 stdio↔HTTP 브리지: 줄 단위 JSON-RPC를 앱의 /mcp 로 전달한다.
import readline from 'node:readline';
const url = process.env.SHORTDRAMA_URL || 'http://127.0.0.1:4800/mcp';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: line });
    const t = await r.text();
    if (t) process.stdout.write(t.replace(/\n/g, '') + '\n');
  } catch (e) {
    const id = (() => { try { return JSON.parse(line).id; } catch { return null; } })();
    if (id !== undefined && id !== null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: '앱에 연결할 수 없습니다: ' + e.message } }) + '\n');
  }
});

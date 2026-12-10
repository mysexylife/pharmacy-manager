// 생성 공급사: OpenAI GPT Image, fal.ai Seedance(이미지→영상), mock(키 없이 흐름 점검용)
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { httpError, absPath, DATA } from './store.js';
import os from 'node:os';

export function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    c.on('error', (e) => reject(e.code === 'ENOENT' ? httpError(500, `${cmd} 실행 파일이 없습니다 (FFmpeg 설치 필요)`) : e));
    c.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} 실패(${code}): ${err.split('\n').slice(-6).join('\n')}`))));
  });
}

const mime = (f) => ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[path.extname(f).slice(1).toLowerCase()] || 'image/png');

async function jsonOrThrow(res, label) {
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) throw new Error(`${label} 오류 ${res.status}: ${body?.error?.message || body?.detail || JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// ---- OpenAI GPT Image ----
// 레퍼런스 이미지가 있으면 /v1/images/edits(image[] 다중 입력), 없으면 /v1/images/generations
export async function openaiImage({ settings, prompt, refFiles }) {
  if (!settings.openaiKey) throw httpError(400, 'OpenAI API 키가 없습니다 (설정 탭)');
  const headers = { Authorization: `Bearer ${settings.openaiKey}` };
  let res;
  if (refFiles.length) {
    const fd = new FormData();
    fd.set('model', settings.imageModel); fd.set('prompt', prompt); fd.set('size', settings.imageSize); fd.set('quality', settings.imageQuality); fd.set('n', '1');
    for (const f of refFiles.slice(0, 10)) fd.append('image[]', new Blob([await fs.readFile(absPath(f))], { type: mime(f) }), path.basename(f));
    res = await fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers, body: fd });
  } else {
    res = await fetch('https://api.openai.com/v1/images/generations', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: settings.imageModel, prompt, size: settings.imageSize, quality: settings.imageQuality, n: 1 }) });
  }
  const body = await jsonOrThrow(res, 'OpenAI 이미지');
  const b64 = body.data?.[0]?.b64_json;
  if (!b64) throw new Error('OpenAI 응답에 이미지가 없습니다');
  return { buf: Buffer.from(b64, 'base64'), ext: 'png' };
}

// ---- fal.ai Seedance 이미지→영상 (큐 API) ----
// 주의: 이 세션에서는 fal.ai에 접근할 수 없어 필드명·허용값을 공식 문서로 확인하지 못했다. 실제 키로 1회 검증 필요.
export async function falVideo({ settings, prompt, imageFile, resolution, duration, generateAudio, aspect = '9:16' }) {
  if (!settings.falKey) throw httpError(400, 'fal.ai API 키가 없습니다 (설정 탭)');
  const dataUri = `data:${mime(imageFile)};base64,${(await fs.readFile(absPath(imageFile))).toString('base64')}`;
  const headers = { Authorization: `Key ${settings.falKey}`, 'Content-Type': 'application/json' };
  const sub = await jsonOrThrow(await fetch(`https://queue.fal.run/${settings.videoEndpoint}`, {
    method: 'POST', headers,
    body: JSON.stringify({ prompt, image_url: dataUri, aspect_ratio: aspect, resolution, duration: String(duration), generate_audio: !!generateAudio }),
  }), 'fal 제출');
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const st = await jsonOrThrow(await fetch(sub.status_url, { headers }), 'fal 상태');
    if (st.status === 'COMPLETED') {
      const out = await jsonOrThrow(await fetch(sub.response_url, { headers }), 'fal 결과');
      const url = out.video?.url;
      if (!url) throw new Error('fal 응답에 video.url이 없습니다');
      const v = await fetch(url);
      if (!v.ok) throw new Error('영상 다운로드 실패 ' + v.status);
      return { buf: Buffer.from(await v.arrayBuffer()), ext: 'mp4' };
    }
    if (st.status === 'FAILED' || st.error) throw new Error('fal 생성 실패: ' + JSON.stringify(st.error || st).slice(0, 300));
  }
  throw new Error('fal 생성 시간 초과(15분)');
}

// ---- mock (FFmpeg로 시험용 이미지/영상 생성; 프롬프트에 FAIL 이 있으면 실패) ----
let mockDelay = Number(process.env.MOCK_DELAY_MS || 150);
export const setMockDelay = (ms) => { mockDelay = ms; };
async function tmpFile(ext) { return path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'sd-')), 'o.' + ext); }

export async function mockImage({ prompt }) {
  await new Promise((r) => setTimeout(r, mockDelay));
  if (/FAIL/.test(prompt)) throw new Error('mock: 의도된 실패');
  const hue = [...prompt].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
  const out = await tmpFile('png');
  await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `testsrc2=size=576x1024:rate=1,hue=h=${hue}`, '-frames:v', '1', out]);
  return { buf: await fs.readFile(out), ext: 'png' };
}
export async function mockVideo({ prompt, imageFile, duration, resolution }) {
  await new Promise((r) => setTimeout(r, mockDelay));
  if (/FAIL/.test(prompt)) throw new Error('mock: 의도된 실패');
  const h = resolution === '480p' ? 480 : 720; const w = Math.round((h * 9) / 16 / 2) * 2;
  const out = await tmpFile('mp4');
  await run('ffmpeg', ['-y', '-loop', '1', '-framerate', '24', '-t', String(duration), '-i', absPath(imageFile), '-f', 'lavfi', '-i', `sine=frequency=330:duration=${duration}`,
    '-vf', `scale=${w}:${h},format=yuv420p`, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', out]);
  return { buf: await fs.readFile(out), ext: 'mp4' };
}
export { DATA };

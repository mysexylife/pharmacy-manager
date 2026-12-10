// FFmpeg 기반 내보내기: 컷 순서대로 배치 → 컷 길이 적용 → 원본 오디오 + 배경음악 믹스 → 9:16 MP4
// 생성 API 키를 전혀 사용하지 않는다.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as store from './store.js';
import { run } from './providers.js';
import { outputSize } from './aspect.js';

// short: 짧은 변 픽셀. 실제 출력 크기는 작품 화면비에 따라 계산한다 (9:16 → 540x960, 16:9 → 960x540, 1:1 → 540x540 …)
export const PRESETS = {
  draft: { short: 540, crf: 30, preset: 'veryfast', label: '초안 (짧은 변 540)' },
  720: { short: 720, crf: 23, preset: 'medium', label: '720p급 (짧은 변 720)' },
  1080: { short: 1080, crf: 20, preset: 'medium', label: '1080p급 (짧은 변 1080)' },
};

async function hasAudio(file) {
  const out = await run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file]);
  return out.trim().length > 0;
}

export async function exportProject(projectId, { quality = 'draft' } = {}) {
  const pr = await store.getProject(projectId);
  if (!pr) throw store.httpError(404, '프로젝트 없음');
  const base = PRESETS[quality];
  if (!base) throw store.httpError(400, '알 수 없는 해상도');
  const q = { ...base, ...outputSize(pr.aspect, base.short) };
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sd-exp-'));
  const warnings = [];
  const segs = [];
  try {
    for (const [i, cut] of pr.cuts.entries()) {
      const vv = cut.video.versions.find((v) => v.id === cut.video.selected);
      const iv = cut.image.versions.find((v) => v.id === cut.image.selected);
      const src = vv || iv;
      if (!src) { warnings.push(`컷 ${cut.label}: 영상·이미지가 없어 건너뜀`); continue; }
      if (!vv) warnings.push(`컷 ${cut.label}: 영상이 없어 정지 이미지로 대체`);
      const d = cut.duration, seg = path.join(tmp, `s${i}.mp4`);
      const vf = `scale=${q.w}:${q.h}:force_original_aspect_ratio=increase,crop=${q.w}:${q.h},setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=${d},format=yuv420p`;
      const inArgs = vv ? ['-i', store.absPath(vv.file)] : ['-loop', '1', '-i', store.absPath(iv.file)];
      const audioIn = vv && (await hasAudio(store.absPath(vv.file)));
      const args = ['-y', ...inArgs];
      if (!audioIn) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
      args.push('-vf', vf, '-af', `aresample=48000,apad,aformat=channel_layouts=stereo,volume=${pr.origVolume}`, '-map', '0:v:0', '-map', audioIn ? '0:a:0' : '1:a:0',
        '-t', String(d), '-c:v', 'libx264', '-preset', q.preset, '-crf', String(q.crf), '-c:a', 'aac', '-ar', '48000', '-b:a', '160k', seg);
      await run('ffmpeg', args);
      segs.push({ seg, d });
    }
    if (!segs.length) throw store.httpError(400, '내보낼 컷이 없습니다 (영상 또는 이미지를 먼저 생성하세요)');
    const total = segs.reduce((a, s) => a + s.d, 0);
    const list = path.join(tmp, 'list.txt');
    await fs.writeFile(list, segs.map((s) => `file '${s.seg}'`).join('\n'));
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}_${quality}.mp4`;
    const rel = `projects/${projectId}/exports/${name}`;
    await fs.mkdir(path.dirname(store.absPath(rel)), { recursive: true });
    const outAbs = store.absPath(rel);
    if (pr.music?.file) {
      const joined = path.join(tmp, 'joined.mp4');
      await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);
      const fadeAt = Math.max(0, total - 2);
      await run('ffmpeg', ['-y', '-i', joined, '-stream_loop', '-1', '-i', store.absPath(pr.music.file),
        '-filter_complex', `[1:a]volume=${pr.musicVolume},afade=t=out:st=${fadeAt}:d=2[m];[0:a][m]amix=inputs=2:duration=first:normalize=0[a]`,
        '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', String(total), '-movflags', '+faststart', outAbs]);
    } else {
      await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', outAbs]);
    }
    const entry = { id: store.uid('x_'), file: rel, quality, label: `${q.w}x${q.h} (${pr.aspect})`, seconds: total, cuts: segs.length, warnings, createdAt: new Date().toISOString() };
    await store.updateProject(projectId, (p) => { p.exports.unshift(entry); p.exports = p.exports.slice(0, 30); });
    return entry;
  } finally {
    fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

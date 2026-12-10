// 화면비 유틸: 작품마다 임의의 "W:H" 비율을 쓸 수 있다.
export const PRESET_ASPECTS = ['9:16', '16:9', '1:1', '4:5', '3:4', '4:3', '21:9'];

export function normalizeAspect(v, fallback = '9:16') {
  const m = /^\s*(\d{1,3}(?:\.\d+)?)\s*[:x×/]\s*(\d{1,3}(?:\.\d+)?)\s*$/.exec(String(v ?? ''));
  if (!m) return fallback;
  const w = Number(m[1]), h = Number(m[2]);
  if (!(w > 0 && h > 0) || Math.max(w / h, h / w) > 4) return fallback; // 4:1 초과 극단 비율 제외
  return `${w}:${h}`;
}
export const ratio = (a) => { const [w, h] = a.split(':').map(Number); return w / h; };

// 출력 해상도: quality 값은 "짧은 변" 기준 (540 → 9:16이면 540x960, 16:9면 960x540). 짝수로 맞춘다.
export function outputSize(aspect, shortSide) {
  const r = ratio(aspect), even = (n) => Math.max(2, Math.round(n / 2) * 2);
  return r >= 1 ? { w: even(shortSide * r), h: even(shortSide) } : { w: even(shortSide), h: even(shortSide / r) };
}

const nearest = (aspect, list) => { const r = Math.log(ratio(aspect)); return list.reduce((b, c) => (Math.abs(Math.log(ratio(c)) - r) < Math.abs(Math.log(ratio(b)) - r) ? c : b)); };
// Seedance(fal) 허용 비율 — 문서 검색 결과 기준(미검증). 다른 비율은 가장 가까운 값으로 생성하고 내보낼 때 맞춰 자른다.
export const videoAspect = (aspect) => nearest(aspect, ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);
// GPT Image 크기 — 1024x1024 / 1536x1024 / 1024x1536 중 가장 가까운 것
export const imageSize = (aspect) => { const r = ratio(aspect); return r > 1.2 ? '1536x1024' : r < 0.83 ? '1024x1536' : '1024x1024'; };

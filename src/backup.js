import { mkdirSync, existsSync, readdirSync, unlinkSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { todayKST } from '../public/dates.js';

// 서버 안 자동 백업: 하루에 한 번 DB 전체를 pharmacy-날짜.db 로 만들고 최근 KEEP개만 남긴다.
// (같은 폴더의 before-reset-*.db 같은 다른 파일은 건드리지 않는다)
export const KEEP = 14;
const NAME = /^pharmacy-(\d{4}-\d{2}-\d{2})\.db$/;

const listBackups = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => NAME.test(n)).sort() : []);

// 오늘 백업이 없으면 만든다. 만들다 만 파일이 남지 않도록 임시 이름으로 만든 뒤 이름을 바꾼다.
export function dailyBackup(db, dir, today = todayKST(), keep = KEEP) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `pharmacy-${today}.db`);
  let made = false;
  if (!existsSync(file)) {
    const tmp = `${file}.tmp`;
    rmSync(tmp, { force: true });
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    renameSync(tmp, file);
    made = true;
  }
  const names = listBackups(dir);
  for (const n of names.slice(0, Math.max(0, names.length - keep))) unlinkSync(join(dir, n));
  return { file, made };
}

export function backupStatus(dir) {
  const names = listBackups(dir);
  return { count: names.length, keep: KEEP, latest: names.length ? NAME.exec(names.at(-1))[1] : null };
}

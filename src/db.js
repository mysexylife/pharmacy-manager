import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const CS_TABLE = (ifNot = '', name = 'cs_cases') => `
CREATE TABLE ${ifNot}${name} (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('side_effect', 'refund', 'reservation', 'order', 'other')),
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  birth TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  due_date TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  done_date TEXT,
  result TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  pw_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 제약회사 -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  rotation_months INTEGER NOT NULL DEFAULT 6
);

-- 금액(amount)은 항상 양수로 두고, 잔고 계산은 kind로 한다.
--   purchase(입고) +, adjust(조정) +/- (부호 있음), return(반품) -, payment(결제) -
-- deleted_at이 있으면 휴지통에 있는 것이다.
CREATE TABLE IF NOT EXISTS vendor_entries (
  id INTEGER PRIMARY KEY,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('purchase', 'payment', 'return', 'adjust')),
  description TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL,
  qty INTEGER,
  return_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ventries ON vendor_entries (vendor_id, date, id);

-- 반품 칸. 처리 완료를 체크하면 vendor_entries에 반품 한 줄이 들어간다.
CREATE TABLE IF NOT EXISTS vendor_returns (
  id INTEGER PRIMARY KEY,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  date TEXT NOT NULL,
  item TEXT NOT NULL,
  qty INTEGER,
  amount INTEGER NOT NULL DEFAULT 0,
  requested INTEGER NOT NULL DEFAULT 0,
  requested_date TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  done_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS vendor_loans (
  id INTEGER PRIMARY KEY,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  date TEXT NOT NULL,
  item TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  returned INTEGER NOT NULL DEFAULT 0,
  returned_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS vendor_notes (
  id INTEGER PRIMARY KEY,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  body TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  done_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);

-- 병원 ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hospitals (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS hospital_products (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  price INTEGER NOT NULL
);

-- 잔고 = 누적(billed - paid). rx(처방조제약)는 original - discount = billed.
-- otc(일반의약품)는 입력 당시의 금액을 그대로 저장한다 (단가표를 바꿔도 과거 내역은 그대로).
CREATE TABLE IF NOT EXISTS hospital_entries (
  id INTEGER PRIMARY KEY,
  hospital_id INTEGER NOT NULL REFERENCES hospitals(id),
  date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rx', 'otc', 'payment', 'adjust')),
  item TEXT NOT NULL DEFAULT '',
  qty INTEGER,
  original INTEGER,
  discount INTEGER,
  billed INTEGER NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_hentries ON hospital_entries (hospital_id, date, id);

-- 병원이 처방전보다 먼저 가져간 조제약. 처방전이 들어와 조제약 외상에 반영되면 확인 체크한다.
CREATE TABLE IF NOT EXISTS hospital_advances (
  id INTEGER PRIMARY KEY,
  hospital_id INTEGER NOT NULL REFERENCES hospitals(id),
  date TEXT NOT NULL,
  item TEXT NOT NULL,
  qty INTEGER,
  done INTEGER NOT NULL DEFAULT 0,
  done_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);

-- 환자 외상 ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credits (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  name TEXT NOT NULL,
  rrn_front TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL,
  memo_done INTEGER NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 0,
  paid_date TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);

-- 고객 응대(CS): 부작용·환불 호소, 해마다 반복되는 예약(달력 등)을 한 곳에서 관리한다.
-- category: side_effect(부작용) | refund(환불) | reservation(예약) | order(제품 주문) | other(기타)
-- birth: 생년월일 숫자만 (6자리 900315 또는 8자리 19900315, 없을 수 있다)
-- due_date: 예약 물건을 전해 줄 날짜나 다시 연락할 날짜 (없을 수 있다)
${CS_TABLE('IF NOT EXISTS ')}

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

// round_unit: 결제 대상 금액을 이 금액 단위로 내림한다 (0이나 1이면 내림 없음)
export const DEFAULT_SETTINGS = { overdue_days: 30, round_unit: 100000 };

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // 예전에 만든 데이터베이스에는 없는 열을 채워 넣는다
  const vendorCols = db.prepare('PRAGMA table_info(vendors)').all().map((c) => c.name);
  if (!vendorCols.includes('rotation_months')) db.exec('ALTER TABLE vendors ADD COLUMN rotation_months INTEGER NOT NULL DEFAULT 6');
  const entryCols = db.prepare('PRAGMA table_info(vendor_entries)').all().map((c) => c.name);
  if (!entryCols.includes('qty')) db.exec('ALTER TABLE vendor_entries ADD COLUMN qty INTEGER');
  const returnCols = db.prepare('PRAGMA table_info(vendor_returns)').all().map((c) => c.name);
  if (!returnCols.includes('qty')) db.exec('ALTER TABLE vendor_returns ADD COLUMN qty INTEGER');
  if (!returnCols.includes('requested')) {
    db.exec('ALTER TABLE vendor_returns ADD COLUMN requested INTEGER NOT NULL DEFAULT 0');
    db.exec('ALTER TABLE vendor_returns ADD COLUMN requested_date TEXT');
    db.exec('UPDATE vendor_returns SET requested = 1, requested_date = date WHERE done = 1'); // 이미 처리 완료된 반품은 요청도 확인된 것으로 본다
  }
  // 없앤 '매년 반복' 기능의 열을 지운다
  const csCols = db.prepare('PRAGMA table_info(cs_cases)').all().map((c) => c.name);
  for (const col of ['repeat_yearly', 'next_id']) if (csCols.includes(col)) db.exec(`ALTER TABLE cs_cases DROP COLUMN ${col}`);
  // 고객 응대 종류에 '제품 주문'이 생기기 전에 만든 표는 종류 제한이 달라서, 표를 새로 만들어 내용을 옮긴다
  const csSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cs_cases'").get()?.sql ?? '';
  if (csSql && !csSql.includes("'order'")) {
    db.exec('BEGIN');
    try {
      db.exec(CS_TABLE('', 'cs_cases_new'));
      db.exec(`INSERT INTO cs_cases_new (id, date, category, name, phone, content, due_date, done, done_date, result, created_at, deleted_at)
        SELECT id, date, category, name, phone, content, due_date, done, done_date, result, created_at, deleted_at FROM cs_cases`);
      db.exec('DROP TABLE cs_cases');
      db.exec('ALTER TABLE cs_cases_new RENAME TO cs_cases');
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  // 생년월일 열이 생기기 전에 만든 표에는 열을 덧붙인다
  if (!db.prepare('PRAGMA table_info(cs_cases)').all().some((c) => c.name === 'birth')) {
    db.exec("ALTER TABLE cs_cases ADD COLUMN birth TEXT NOT NULL DEFAULT ''");
  }
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? Number(row.value) : DEFAULT_SETTINGS[key];
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function audit(db, action, detail = '') {
  db.prepare('INSERT INTO audit_log (action, detail) VALUES (?, ?)').run(action, detail);
}

import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { buildPlan, summarize, commit as commitImport } from './import.js';
import { audit, tx, getSetting, setSetting, DEFAULT_SETTINGS } from './db.js';
import { backupStatus } from './backup.js';
import {
  hashPassword, verifyPassword, createSession, destroySession, destroyOtherSessions,
} from './auth.js';
import {
  parseDate, todayKST, addMonths, endOfMonth, daysBetween, monthOf, formatDate,
} from '../public/dates.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---- 입력 검사 -------------------------------------------------------
function date(v, label = '날짜') {
  const iso = parseDate(typeof v === 'string' ? v : '', todayKST());
  if (!iso) throw new HttpError(400, `${label} 형식이 올바르지 않습니다 (예: 26.10.31)`);
  return iso;
}

function money(v, label, { signed = false, optional = false, blank } = {}) {
  if (v === undefined || v === null || v === '') {
    if (optional) return null;
    if (blank !== undefined) return blank;
    throw new HttpError(400, `${label}을(를) 입력하세요`);
  }
  const n = typeof v === 'string' ? Number(v.replace(/[,\s원]/g, '')) : v;
  if (!Number.isSafeInteger(n)) throw new HttpError(400, `${label}은(는) 숫자(정수)여야 합니다`);
  if (!signed && n < 0) throw new HttpError(400, `${label}은(는) 0 이상이어야 합니다`);
  return n;
}

function str(v, label, { required = false, max = 200 } = {}) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) throw new HttpError(400, `${label}을(를) 입력하세요`);
  if (s.length > max) throw new HttpError(400, `${label}이(가) 너무 깁니다`);
  return s;
}

const flag = (v) => (v ? 1 : 0);
const id = (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, '찾을 수 없습니다');
  return n;
};
const now = () => new Date().toISOString();
const must = (row) => {
  if (!row) throw new HttpError(404, '찾을 수 없습니다');
  return row;
};

function password(v) {
  if (typeof v !== 'string' || v.length < 10) throw new HttpError(400, '비밀번호는 10자 이상이어야 합니다');
  return v;
}

// 잔고에 미치는 영향: 입고·조정은 더하고, 반품·결제는 뺀다.
const VENDOR_DELTA = `CASE kind WHEN 'purchase' THEN amount WHEN 'adjust' THEN amount ELSE -amount END`;

function uniqueName(fn) {
  try {
    return fn();
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, '이미 있는 이름입니다');
    throw e;
  }
}

// ---- 장부 계산 -----------------------------------------------------------
// 날짜순으로 쌓아 잔고를 구한 뒤, from 이전 내역은 "이전 잔액" 한 줄로 접는다.
function foldLedger(rows, deltaOf, from) {
  let balance = 0;
  const all = rows.map((r) => ({ ...r, balance: (balance += deltaOf(r)) }));
  let start = from ? all.findIndex((e) => e.date >= from) : 0;
  if (start === -1) start = all.length;
  return {
    entries: all.slice(start).reverse(), // 화면에는 최근 것이 위에 온다
    opening: start > 0 ? all[start - 1].balance : 0,
    hasEarlier: start > 0,
    balance,
  };
}

function fromParam(query) {
  return query.get('from') ? date(query.get('from'), '시작 날짜') : null;
}

export function buildRoutes(db, ctx = {}) {
  const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const q = (sql) => db.prepare(sql);

  const vendor = (v) => must(q('SELECT * FROM vendors WHERE id = ?').get(id(v)));
  const hospital = (v) => must(q('SELECT * FROM hospitals WHERE id = ?').get(id(v)));

  // ---- 제약회사: 목록용 요약 ------------------------------------------
  function pendingCounts() {
    const returns = q(`SELECT vendor_id, COUNT(*) AS n FROM vendor_returns
      WHERE done = 0 AND deleted_at IS NULL GROUP BY vendor_id`).all();
    const loans = q(`SELECT vendor_id, COUNT(*) AS n FROM vendor_loans
      WHERE returned = 0 AND deleted_at IS NULL GROUP BY vendor_id`).all();
    const notes = q(`SELECT vendor_id, COUNT(*) AS n FROM vendor_notes
      WHERE done = 0 AND deleted_at IS NULL GROUP BY vendor_id`).all();
    const map = (rows) => new Map(rows.map((r) => [r.vendor_id, r.n]));
    return { returns: map(returns), loans: map(loans), notes: map(notes) };
  }

  function pendingLists(vendorId) {
    const where = vendorId ? 'AND r.vendor_id = ?' : '';
    const args = vendorId ? [vendorId] : [];
    return {
      returns: q(`SELECT r.id, r.vendor_id, v.name AS vendor, r.date, r.item, r.qty, r.amount, r.requested, r.requested_date
        FROM vendor_returns r JOIN vendors v ON v.id = r.vendor_id
        WHERE r.done = 0 AND r.deleted_at IS NULL ${where} ORDER BY r.date, r.id`).all(...args),
      loans: q(`SELECT r.id, r.vendor_id, v.name AS vendor, r.date, r.item, r.qty
        FROM vendor_loans r JOIN vendors v ON v.id = r.vendor_id
        WHERE r.returned = 0 AND r.deleted_at IS NULL ${where} ORDER BY r.date, r.id`).all(...args),
    };
  }

  // ---- 이번 달 결제 대상 ------------------------------------------------
  // 이번에 결제할 금액 = (회전 개월 수 전 월말 잔고) - 그 이후 결제액 - 그 이후 반품액 (음수면 0).
  // 회전 개월 수는 제약회사마다 다르고, 계산된 금액은 설정한 단위(기본 10만원)로 내림한다.
  const floorTo = (n, unit) => (unit > 1 ? Math.floor(n / unit) * unit : n);

  function dueFor(month) {
    const monthStart = `${month}-01`;
    const monthEnd = endOfMonth(monthStart);
    const unit = getSetting(db, 'round_unit');
    const agg = q(`
      SELECT
        COALESCE(SUM(CASE WHEN e.date <= :cutoff THEN ${VENDOR_DELTA} END), 0) AS pool,
        COALESCE(SUM(CASE WHEN e.date > :cutoff AND e.date <= :end AND e.kind = 'payment' THEN e.amount END), 0) AS paid,
        COALESCE(SUM(CASE WHEN e.date > :cutoff AND e.date <= :end AND e.kind = 'return' THEN e.amount END), 0) AS returned,
        COALESCE(SUM(CASE WHEN e.date >= :start AND e.date <= :end AND e.kind = 'payment' THEN e.amount END), 0) AS paidMonth,
        COALESCE(SUM(${VENDOR_DELTA}), 0) AS balance
      FROM vendor_entries e WHERE e.vendor_id = :vid AND e.deleted_at IS NULL`);
    const counts = pendingCounts();
    const out = q('SELECT id, name, rotation_months FROM vendors WHERE active = 1 ORDER BY name').all().map((v) => {
      const cutoff = endOfMonth(addMonths(monthStart, -v.rotation_months));
      const r = agg.get({ vid: v.id, cutoff, start: monthStart, end: monthEnd });
      const dueExact = Math.max(0, r.pool - r.paid - r.returned);
      return {
        id: v.id, name: v.name, rotation_months: v.rotation_months, cutoff, ...r,
        dueExact, due: floorTo(dueExact, unit),
        pendingReturns: counts.returns.get(v.id) ?? 0,
        openLoans: counts.loans.get(v.id) ?? 0,
        openNotes: counts.notes.get(v.id) ?? 0,
      };
    });
    return {
      month, monthEnd, roundUnit: unit, rows: out,
      total: out.reduce((s, r) => s + r.due, 0),
      pending: pendingLists(null),
      notes: q(`SELECT n.id, n.vendor_id, v.name AS vendor, n.body, n.done, n.done_date, date(n.created_at, '+9 hours') AS date
        FROM vendor_notes n JOIN vendors v ON v.id = n.vendor_id
        WHERE n.done = 0 AND n.deleted_at IS NULL ORDER BY n.id`).all(),
    };
  }

  // ---- 고객 응대(CS) -----------------------------------------------------
  const CS_CATEGORIES = ['side_effect', 'refund', 'reservation', 'order', 'other'];
  function csCategory(v) {
    if (!CS_CATEGORIES.includes(v)) throw new HttpError(400, '종류가 올바르지 않습니다');
    return v;
  }
  function csPhone(v) {
    const phone = str(v, '연락처', { max: 20 });
    if (phone && !/^[0-9+\-() ]+$/.test(phone)) throw new HttpError(400, '연락처는 숫자와 - 만 쓸 수 있습니다');
    return phone;
  }

  // 생년월일: 6자리(900315)나 8자리(19900315)만 받아 숫자로 저장한다. 90.03.15 · 1990-03-15 처럼 써도 숫자만 남긴다.
  function csBirth(v) {
    const digits = String(v ?? '').replace(/\D/g, '');
    if (!digits) return '';
    const bad = () => new HttpError(400, '생년월일은 숫자 6자리(예: 900315)나 8자리(예: 19900315)로 써 주세요');
    if (digits.length !== 6 && digits.length !== 8) throw bad();
    const month = Number(digits.slice(-4, -2));
    const day = Number(digits.slice(-2));
    if (month < 1 || month > 12 || day < 1 || day > 31) throw bad();
    if (digits.length === 8 && (Number(digits.slice(0, 4)) < 1900 || Number(digits.slice(0, 4)) > 2100)) throw bad();
    return digits;
  }

  // ---- 환자 외상 ---------------------------------------------------------
  function creditRow(r, today, overdueDays) {
    const days = daysBetween(r.date, today);
    return { ...r, days, overdue: !r.paid && days >= overdueDays };
  }

  // ---- 휴지통 ------------------------------------------------------------
  const TRASH = {
    vendor_entries: {
      sql: `SELECT t.id, t.deleted_at, t.date, v.name || ' · ' || t.description || ' ' || t.amount AS label
            FROM vendor_entries t JOIN vendors v ON v.id = t.vendor_id WHERE t.deleted_at IS NOT NULL AND t.return_id IS NULL`,
    },
    vendor_returns: {
      sql: `SELECT t.id, t.deleted_at, t.date, v.name || ' · 반품 ' || t.item AS label
            FROM vendor_returns t JOIN vendors v ON v.id = t.vendor_id WHERE t.deleted_at IS NOT NULL`,
    },
    vendor_loans: {
      sql: `SELECT t.id, t.deleted_at, t.date, v.name || ' · 차용 ' || t.item AS label
            FROM vendor_loans t JOIN vendors v ON v.id = t.vendor_id WHERE t.deleted_at IS NOT NULL`,
    },
    vendor_notes: {
      sql: `SELECT t.id, t.deleted_at, t.created_at AS date, v.name || ' · 메모 ' || t.body AS label
            FROM vendor_notes t JOIN vendors v ON v.id = t.vendor_id WHERE t.deleted_at IS NOT NULL`,
    },
    hospital_advances: {
      sql: `SELECT t.id, t.deleted_at, t.date, h.name || ' · 미리 가져간 조제약 ' || t.item AS label
            FROM hospital_advances t JOIN hospitals h ON h.id = t.hospital_id WHERE t.deleted_at IS NOT NULL`,
    },
    hospital_entries: {
      sql: `SELECT t.id, t.deleted_at, t.date, h.name || ' · ' || t.item || ' ' || (t.billed + t.paid) AS label
            FROM hospital_entries t JOIN hospitals h ON h.id = t.hospital_id WHERE t.deleted_at IS NOT NULL`,
    },
    cs_cases: {
      sql: `SELECT t.id, t.deleted_at, t.date, '고객 응대 · ' || t.name || ' ' || substr(t.content, 1, 20) AS label
            FROM cs_cases t WHERE t.deleted_at IS NOT NULL`,
    },
    credits: {
      sql: `SELECT t.id, t.deleted_at, t.date, '환자 외상 · ' || t.name || ' ' || t.amount AS label
            FROM credits t WHERE t.deleted_at IS NOT NULL`,
    },
  };

  function backupDownload(action) {
    const tmp = join(tmpdir(), `pharmacy-backup-${randomUUID()}.db`);
    try {
      db.exec(`VACUUM INTO '${tmp}'`);
      audit(db, action);
      return { raw: readFileSync(tmp), contentType: 'application/octet-stream', filename: `pharmacy-backup-${todayKST()}.db` };
    } finally {
      try { unlinkSync(tmp); } catch { /* 이미 없으면 그만 */ }
    }
  }

  function softDelete(table, rowId) {
    const stamp = now();
    const res = q(`UPDATE ${table} SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`).run(stamp, rowId);
    if (!res.changes) throw new HttpError(404, '찾을 수 없습니다');
    if (table === 'vendor_returns') {
      q('UPDATE vendor_entries SET deleted_at = ? WHERE return_id = ? AND deleted_at IS NULL').run(stamp, rowId);
    }
    return stamp;
  }

  function purgeTrash() {
    const limit = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    tx(db, () => {
      q('DELETE FROM vendor_entries WHERE deleted_at < ?').run(limit);
      for (const t of ['vendor_returns', 'vendor_loans', 'vendor_notes', 'hospital_entries', 'hospital_advances', 'credits', 'cs_cases']) {
        q(`DELETE FROM ${t} WHERE deleted_at < ?`).run(limit);
      }
    });
  }
  ctx.purgeTrash = purgeTrash;

  // 엑셀 파일(base64)을 읽어 가져오기 계획을 만든다.
  function readPlan(body) {
    const files = Array.isArray(body.files) ? body.files : [];
    if (!files.length || files.length > 4 || files.some((f) => typeof f !== 'string')) throw new HttpError(400, '엑셀 파일을 선택하세요');
    try {
      return buildPlan(files.map((f) => Buffer.from(f, 'base64')));
    } catch (e) {
      throw new HttpError(400, `엑셀 파일을 읽을 수 없습니다: ${e.message}`);
    }
  }

  // ---- CSV (엑셀에서 바로 열린다) ------------------------------------------
  const csvCell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // 엑셀 수식으로 해석되지 않게
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = (headers, rows) =>
    '﻿' + [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  const csvResult = (name, text) => ({ raw: Buffer.from(text, 'utf8'), contentType: 'text/csv; charset=utf-8', filename: name });

  return [
    // ===== 인증 ===========================================================
    {
      method: 'GET', path: '/api/me', access: 'public',
      handler: ({ user }) => ({ body: { user, setup: !user && userCount() === 0 } }),
    },
    {
      method: 'POST', path: '/api/setup', access: 'public',
      handler: ({ body }) => {
        if (userCount() > 0) throw new HttpError(403, '이미 설정되었습니다');
        const username = str(body.username, '아이디', { required: true, max: 40 });
        const r = q('INSERT INTO users (username, pw_hash) VALUES (?, ?)').run(username, hashPassword(password(body.password)));
        const user = { id: Number(r.lastInsertRowid), username };
        audit(db, 'setup', username);
        return { body: { user }, session: createSession(db, user, true) };
      },
    },
    {
      method: 'POST', path: '/api/login', access: 'public',
      handler: ({ body, rateLimit }) => {
        const username = str(body.username, '아이디', { max: 40 });
        rateLimit(username);
        const row = q('SELECT * FROM users WHERE username = ?').get(username);
        // 아이디가 없어도 같은 비용의 계산을 해서 응답 시간 차이를 줄인다.
        const ok = row
          ? verifyPassword(String(body.password ?? ''), row.pw_hash)
          : (verifyPassword('x', hashPassword('y')), false);
        if (!ok) throw new HttpError(401, '아이디 또는 비밀번호가 올바르지 않습니다');
        const user = { id: row.id, username: row.username };
        audit(db, 'login', username);
        return { body: { user }, session: createSession(db, user, Boolean(body.remember)) };
      },
    },
    {
      method: 'POST', path: '/api/logout', access: 'user',
      handler: ({ token }) => {
        destroySession(db, token);
        return { body: { ok: true }, clearSession: true };
      },
    },
    {
      method: 'POST', path: '/api/password', access: 'user',
      handler: ({ user, token, body }) => {
        const row = q('SELECT * FROM users WHERE id = ?').get(user.id);
        if (!verifyPassword(String(body.current ?? ''), row.pw_hash)) throw new HttpError(400, '현재 비밀번호가 맞지 않습니다');
        q('UPDATE users SET pw_hash = ? WHERE id = ?').run(hashPassword(password(body.next)), user.id);
        destroyOtherSessions(db, user.id, token); // 다른 기기는 다시 로그인해야 한다
        audit(db, 'password', user.username);
        return { body: { ok: true } };
      },
    },

    // ===== 설정 ===========================================================
    {
      method: 'GET', path: '/api/settings', access: 'user',
      handler: () => ({
        body: Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, getSetting(db, k)])),
      }),
    },
    {
      method: 'PUT', path: '/api/settings', access: 'user',
      handler: ({ body }) => {
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (body[key] === undefined) continue;
          const n = money(body[key], key);
          if (key === 'overdue_days' && n < 1) throw new HttpError(400, '연체 기준은 1일 이상이어야 합니다');
          if (key === 'round_unit' && n > 100000000) throw new HttpError(400, '내림 단위가 너무 큽니다');
          setSetting(db, key, n);
        }
        audit(db, 'settings', JSON.stringify(body));
        return { body: Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, getSetting(db, k)])) };
      },
    },

    // ===== 엑셀 가져오기 ====================================================
    {
      method: 'POST', path: '/api/import/preview', access: 'user', bodyLimit: 40 * 1024 * 1024,
      // 미리보기: 엑셀 내용과 함께 "지금 앱에 들어 있는 숫자"도 같이 보여 줘서, 앱이 엑셀과 맞는지 바로 대조할 수 있다.
      handler: ({ body }) => {
        const s = summarize(readPlan(body));
        const app = new Map(q(`SELECT v.name, COALESCE(SUM(CASE e.kind WHEN 'purchase' THEN e.amount WHEN 'adjust' THEN e.amount ELSE -e.amount END), 0) AS balance
          FROM vendors v LEFT JOIN vendor_entries e ON e.vendor_id = v.id AND e.deleted_at IS NULL GROUP BY v.id`).all().map((r) => [r.name, r.balance]));
        s.vendors = s.vendors.map((v) => ({ ...v, app: app.has(v.name) ? app.get(v.name) : null }));
        if (s.hospital) s.hospital.app = q('SELECT COALESCE(SUM(billed - paid), 0) AS n FROM hospital_entries WHERE deleted_at IS NULL').get().n;
        if (s.credits) {
          const c = q('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM credits WHERE paid = 0 AND deleted_at IS NULL').get();
          s.credits.appOpen = c.n;
          s.credits.appOpenTotal = c.total;
        }
        return { body: s };
      },
    },
    {
      method: 'POST', path: '/api/import/commit', access: 'user', bodyLimit: 40 * 1024 * 1024,
      handler: ({ user, body }) => {
        const useComputed = Array.isArray(body.useComputed) ? body.useComputed.filter((x) => typeof x === 'string') : [];
        const reset = body.reset === true;
        let backup = null;
        if (reset) {
          // 장부를 모두 지우고 가져오는 경우: 비밀번호와 확인 글자를 확인하고, 지우기 전에 서버 안에 백업을 만든다.
          const row = q('SELECT * FROM users WHERE id = ?').get(user.id);
          if (!verifyPassword(String(body.password ?? ''), row.pw_hash)) throw new HttpError(400, '비밀번호가 맞지 않습니다');
          if (body.confirm !== '초기화') throw new HttpError(400, '확인 칸에 "초기화"라고 입력하세요');
        }
        const plan = readPlan(body); // 파일이 잘못됐으면 여기서 멈추므로 아무것도 지워지지 않는다
        if (reset) {
          const file = q("SELECT file FROM pragma_database_list WHERE name = 'main'").get()?.file;
          if (file) {
            const dir = join(dirname(file), 'backups');
            mkdirSync(dir, { recursive: true });
            backup = join(dir, `before-reset-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
            db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
          }
          audit(db, 'import.reset', backup ?? 'memory');
        }
        const result = commitImport(db, plan, { useComputed, reset });
        return { body: { ...result, backup: backup ? backup.split(/[\\/]/).pop() : null } };
      },
    },

    // ===== 제약회사 ========================================================
    {
      method: 'GET', path: '/api/vendors', access: 'user',
      handler: () => {
        const counts = pendingCounts();
        const rows = q(`
          SELECT v.id, v.name, v.active, v.rotation_months, COALESCE(SUM(e.delta), 0) AS balance
          FROM vendors v
          LEFT JOIN (SELECT vendor_id, ${VENDOR_DELTA} AS delta FROM vendor_entries WHERE deleted_at IS NULL) e
            ON e.vendor_id = v.id
          GROUP BY v.id ORDER BY v.active DESC, v.name`).all();
        return {
          body: rows.map((r) => ({
            ...r,
            pendingReturns: counts.returns.get(r.id) ?? 0,
            openLoans: counts.loans.get(r.id) ?? 0,
            openNotes: counts.notes.get(r.id) ?? 0,
          })),
        };
      },
    },
    {
      method: 'POST', path: '/api/vendors', access: 'user',
      handler: ({ body }) => {
        const name = str(body.name, '제약회사 이름', { required: true, max: 60 });
        return uniqueName(() => {
          const r = q('INSERT INTO vendors (name, sort) VALUES (?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM vendors))').run(name);
          audit(db, 'vendor.create', name);
          return { status: 201, body: { id: Number(r.lastInsertRowid), name } };
        });
      },
    },
    {
      method: 'PATCH', path: '/api/vendors/:id', access: 'user',
      handler: ({ params, body }) => {
        const v = vendor(params.id);
        uniqueName(() => {
          if (body.name !== undefined) q('UPDATE vendors SET name = ? WHERE id = ?').run(str(body.name, '이름', { required: true, max: 60 }), v.id);
        });
        if (body.active !== undefined) q('UPDATE vendors SET active = ? WHERE id = ?').run(flag(body.active), v.id);
        if (body.rotation_months !== undefined) {
          const m = money(body.rotation_months, '회전 개월 수');
          if (m < 1 || m > 36) throw new HttpError(400, '회전 개월 수는 1~36개월 사이로 입력하세요');
          q('UPDATE vendors SET rotation_months = ? WHERE id = ?').run(m, v.id);
        }
        audit(db, 'vendor.update', `${v.name} ${JSON.stringify(body)}`);
        return { body: { ok: true } };
      },
    },
    {
      method: 'GET', path: '/api/vendors/:id/ledger', access: 'user',
      handler: ({ params, query }) => {
        const v = vendor(params.id);
        const from = fromParam(query);
        const rows = q(`SELECT id, date, kind, description, amount, qty, return_id FROM vendor_entries
          WHERE vendor_id = ? AND deleted_at IS NULL ORDER BY date, id`).all(v.id);
        const folded = foldLedger(rows, (r) => (r.kind === 'purchase' || r.kind === 'adjust' ? r.amount : -r.amount), from);
        const since = from ?? '0000-00-00';
        const returns = q(`SELECT id, date, item, qty, amount, requested, requested_date, done, done_date FROM vendor_returns
          WHERE vendor_id = ? AND deleted_at IS NULL AND (done = 0 OR COALESCE(done_date, date) >= ?)
          ORDER BY done, date DESC, id DESC`).all(v.id, since);
        const loans = q(`SELECT id, date, item, qty, returned, returned_date FROM vendor_loans
          WHERE vendor_id = ? AND deleted_at IS NULL AND (returned = 0 OR COALESCE(returned_date, date) >= ?)
          ORDER BY returned, date DESC, id DESC`).all(v.id, since);
        const notes = q(`SELECT id, body, done, done_date, date(created_at, '+9 hours') AS date FROM vendor_notes
          WHERE vendor_id = ? AND deleted_at IS NULL ORDER BY done, id DESC`).all(v.id);
        return { body: { vendor: v, ...folded, returns, loans, notes } };
      },
    },
    {
      method: 'POST', path: '/api/vendors/:id/entries', access: 'user',
      handler: ({ params, body }) => {
        const v = vendor(params.id);
        const kind = body.kind;
        if (!['purchase', 'payment', 'adjust'].includes(kind)) throw new HttpError(400, '구분이 올바르지 않습니다');
        const row = {
          date: date(body.date),
          description: str(body.description, '내용', { required: kind === 'purchase' }) || (kind === 'payment' ? '결제' : '조정'),
          amount: money(body.amount, '금액', { signed: kind === 'adjust' }),
        };
        if (kind !== 'adjust' && row.amount === 0) throw new HttpError(400, '금액은 0보다 커야 합니다');
        const qty = money(body.qty, '수량', { optional: true });
        const r = q('INSERT INTO vendor_entries (vendor_id, date, kind, description, amount, qty) VALUES (?, ?, ?, ?, ?, ?)')
          .run(v.id, row.date, kind, row.description, row.amount, qty);
        audit(db, 'entry.create', `${v.name} ${kind} ${row.date} ${row.amount}`);
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      },
    },
    {
      method: 'PATCH', path: '/api/entries/:id', access: 'user',
      handler: ({ params, body }) => {
        const e = must(q('SELECT * FROM vendor_entries WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        if (e.return_id) throw new HttpError(400, '반품은 반품 칸에서 고쳐 주세요');
        const next = {
          date: body.date !== undefined ? date(body.date) : e.date,
          description: body.description !== undefined ? str(body.description, '내용', { max: 200 }) : e.description,
          amount: body.amount !== undefined ? money(body.amount, '금액', { signed: e.kind === 'adjust' }) : e.amount,
        };
        const qty = body.qty !== undefined ? money(body.qty, '수량', { optional: true }) : e.qty;
        q('UPDATE vendor_entries SET date = ?, description = ?, amount = ?, qty = ? WHERE id = ?').run(next.date, next.description, next.amount, qty, e.id);
        audit(db, 'entry.update', `${e.id} ${JSON.stringify(next)}`);
        return { body: { ok: true } };
      },
    },
    {
      method: 'DELETE', path: '/api/entries/:id', access: 'user',
      handler: ({ params }) => {
        const e = must(q('SELECT * FROM vendor_entries WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        if (e.return_id) throw new HttpError(400, '반품은 반품 칸에서 처리 완료 체크를 풀어 주세요');
        softDelete('vendor_entries', e.id);
        audit(db, 'entry.delete', `${e.id} ${e.date} ${e.description} ${e.amount}`);
        return { body: { ok: true } };
      },
    },

    // ---- 반품 칸 -------------------------------------------------------
    {
      method: 'POST', path: '/api/vendors/:id/returns', access: 'user',
      handler: ({ params, body }) => {
        const v = vendor(params.id);
        const qty = money(body.qty, '수량');
        if (qty < 1) throw new HttpError(400, '수량은 1 이상이어야 합니다');
        const r = q('INSERT INTO vendor_returns (vendor_id, date, item, qty, amount) VALUES (?, ?, ?, ?, ?)').run(
          v.id, body.date ? date(body.date) : todayKST(), str(body.item, '품목명', { required: true }), qty, money(body.amount, '반품액', { blank: 0 }), // 날짜를 안 보내면 오늘이 등록일자
        );
        audit(db, 'return.create', `${v.name} ${body.item}`);
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      },
    },
    {
      method: 'PATCH', path: '/api/returns/:id', access: 'user',
      handler: ({ params, body }) => tx(db, () => {
        const r = must(q('SELECT * FROM vendor_returns WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        const editing = ['date', 'item', 'amount', 'qty'].some((k) => body[k] !== undefined)
          || (r.done && body.done === undefined && body.done_date !== undefined);
        if (editing) {
          const next = {
            date: body.date !== undefined ? date(body.date) : r.date,
            item: body.item !== undefined ? str(body.item, '품목명', { required: true }) : r.item,
            amount: body.amount !== undefined ? money(body.amount, '반품액') : r.amount,
            qty: body.qty !== undefined ? money(body.qty, '수량') : r.qty,
          };
          q('UPDATE vendor_returns SET date = ?, item = ?, amount = ?, qty = ? WHERE id = ?').run(next.date, next.item, next.amount, next.qty, r.id);
          if (r.done) { // 처리 완료된 반품을 고치면 장부의 반품 줄도 같이 바뀐다 (장부 날짜 = 처리 완료 날짜)
            if (!(next.amount > 0)) throw new HttpError(400, '처리 완료된 반품은 반품 금액이 있어야 합니다');
            const doneDate = body.done_date !== undefined ? date(body.done_date, '처리 완료 날짜') : r.done_date;
            q('UPDATE vendor_returns SET done_date = ? WHERE id = ?').run(doneDate, r.id);
            q('UPDATE vendor_entries SET date = ?, description = ?, amount = ?, qty = ? WHERE return_id = ? AND deleted_at IS NULL').run(doneDate, next.item, next.amount, next.qty, r.id);
          }
        }
        // 1단계: 반품 요청 확인 (제약회사에 반품을 요청했고 확인받았을 때)
        if (body.requested !== undefined && !r.done) {
          const when = body.requested ? (body.requested_date ? date(body.requested_date, '요청 확인 날짜') : todayKST()) : null;
          q('UPDATE vendor_returns SET requested = ?, requested_date = ? WHERE id = ?').run(flag(body.requested), when, r.id);
        }
        // 2단계: 반품 처리된 명세서를 받으면 금액을 적고 처리 완료. 장부에는 처리 완료 날짜로 들어간다.
        if (body.done !== undefined) {
          const fresh = q('SELECT * FROM vendor_returns WHERE id = ?').get(r.id);
          if (body.done && !fresh.done) {
            if (!fresh.amount) throw new HttpError(400, '반품액을 먼저 입력하세요');
            const doneDate = body.done_date ? date(body.done_date, '처리 날짜') : todayKST();
            q('UPDATE vendor_returns SET done = 1, done_date = ? WHERE id = ?').run(doneDate, r.id);
            q('INSERT INTO vendor_entries (vendor_id, date, kind, description, amount, return_id, qty) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(r.vendor_id, doneDate, 'return', fresh.item, fresh.amount, r.id, fresh.qty);
          } else if (!body.done && fresh.done) {
            q('UPDATE vendor_returns SET done = 0, done_date = NULL WHERE id = ?').run(r.id);
            q('DELETE FROM vendor_entries WHERE return_id = ?').run(r.id); // 체크를 풀면 장부에서 빠진다
          }
        }
        audit(db, 'return.update', `${r.id} ${JSON.stringify(body)}`);
        return { body: { ok: true } };
      }),
    },
    {
      method: 'DELETE', path: '/api/returns/:id', access: 'user',
      handler: ({ params }) => tx(db, () => {
        softDelete('vendor_returns', id(params.id));
        return { body: { ok: true } };
      }),
    },

    // ---- 차용 ----------------------------------------------------------
    {
      method: 'POST', path: '/api/vendors/:id/loans', access: 'user',
      handler: ({ params, body }) => {
        const v = vendor(params.id);
        const qty = money(body.qty, '개수', { blank: 1 });
        if (qty < 1) throw new HttpError(400, '개수는 1 이상이어야 합니다');
        const r = q('INSERT INTO vendor_loans (vendor_id, date, item, qty) VALUES (?, ?, ?, ?)')
          .run(v.id, date(body.date), str(body.item, '품목', { required: true }), qty);
        audit(db, 'loan.create', `${v.name} ${body.item} ${qty}`);
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      },
    },
    {
      method: 'PATCH', path: '/api/loans/:id', access: 'user',
      handler: ({ params, body }) => {
        const l = must(q('SELECT * FROM vendor_loans WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        if (body.returned !== undefined) {
          const when = body.returned ? (body.returned_date ? date(body.returned_date, '반환 날짜') : todayKST()) : null;
          q('UPDATE vendor_loans SET returned = ?, returned_date = ? WHERE id = ?').run(flag(body.returned), when, l.id);
        }
        if (body.item !== undefined || body.qty !== undefined || body.date !== undefined) {
          q('UPDATE vendor_loans SET date = ?, item = ?, qty = ? WHERE id = ?').run(
            body.date !== undefined ? date(body.date) : l.date,
            body.item !== undefined ? str(body.item, '품목', { required: true }) : l.item,
            body.qty !== undefined ? money(body.qty, '개수') : l.qty, l.id,
          );
        }
        audit(db, 'loan.update', `${l.id} ${JSON.stringify(body)}`);
        return { body: { ok: true } };
      },
    },
    {
      method: 'DELETE', path: '/api/loans/:id', access: 'user',
      handler: ({ params }) => {
        softDelete('vendor_loans', id(params.id));
        return { body: { ok: true } };
      },
    },

    // ---- 특이사항 메모 -----------------------------------------------------------
    {
      method: 'POST', path: '/api/vendors/:id/notes', access: 'user',
      handler: ({ params, body }) => {
        const v = vendor(params.id);
        const r = q('INSERT INTO vendor_notes (vendor_id, body) VALUES (?, ?)').run(v.id, str(body.body, '메모', { required: true, max: 500 }));
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      },
    },
    {
      method: 'PATCH', path: '/api/notes/:id', access: 'user',
      handler: ({ params, body }) => {
        const n = must(q('SELECT * FROM vendor_notes WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        if (body.body !== undefined) q('UPDATE vendor_notes SET body = ? WHERE id = ?').run(str(body.body, '메모', { required: true, max: 500 }), n.id);
        if (body.done !== undefined) q('UPDATE vendor_notes SET done = ?, done_date = ? WHERE id = ?').run(flag(body.done), body.done ? todayKST() : null, n.id);
        return { body: { ok: true } };
      },
    },
    {
      method: 'DELETE', path: '/api/notes/:id', access: 'user',
      handler: ({ params }) => {
        softDelete('vendor_notes', id(params.id));
        return { body: { ok: true } };
      },
    },

    // ---- 이번 달 결제 대상 ----------------------------------------------------
    {
      method: 'GET', path: '/api/due', access: 'user',
      handler: ({ query }) => {
        const month = query.get('month') || monthOf(todayKST());
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, '월 형식이 올바르지 않습니다 (YYYY-MM)');
        return { body: dueFor(month) };
      },
    },

    // ===== 병원 =============================================================
    {
      method: 'GET', path: '/api/hospitals', access: 'user',
      handler: () => ({
        body: q(`SELECT h.id, h.name, h.active,
            COALESCE(SUM(e.billed - e.paid), 0) AS balance
          FROM hospitals h LEFT JOIN hospital_entries e ON e.hospital_id = h.id AND e.deleted_at IS NULL
          GROUP BY h.id ORDER BY h.active DESC, h.name`).all(),
      }),
    },
    {
      method: 'POST', path: '/api/hospitals', access: 'user',
      handler: ({ body }) => {
        const name = str(body.name, '병원 이름', { required: true, max: 60 });
        return uniqueName(() => {
          const r = q('INSERT INTO hospitals (name) VALUES (?)').run(name);
          audit(db, 'hospital.create', name);
          return { status: 201, body: { id: Number(r.lastInsertRowid), name } };
        });
      },
    },
    {
      method: 'GET', path: '/api/hospitals/:id/ledger', access: 'user',
      handler: ({ params, query }) => {
        const h = hospital(params.id);
        const rows = q(`SELECT id, date, kind, item, qty, original, discount, billed, paid FROM hospital_entries
          WHERE hospital_id = ? AND deleted_at IS NULL ORDER BY date, id`).all(h.id);
        const advances = q(`SELECT id, date, item, qty, done, done_date FROM hospital_advances
          WHERE hospital_id = ? AND deleted_at IS NULL ORDER BY done, date DESC, id DESC LIMIT 300`).all(h.id);
        return { body: { hospital: h, ...foldLedger(rows, (r) => r.billed - r.paid, fromParam(query)), advances } };
      },
    },
    // 처방전보다 먼저 가져간 조제약 기록 (처방전이 들어오면 확인 체크)
    {
      method: 'POST', path: '/api/hospitals/:id/advances', access: 'user',
      handler: ({ params, body }) => {
        const h = hospital(params.id);
        const qty = money(body.qty, '수량', { blank: 1 });
        const r = q('INSERT INTO hospital_advances (hospital_id, date, item, qty) VALUES (?, ?, ?, ?)')
          .run(h.id, date(body.date), str(body.item, '품목', { required: true }), qty);
        audit(db, 'advance.create', `${h.name} ${body.item} ${qty}`);
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      },
    },
    {
      method: 'PATCH', path: '/api/advances/:id', access: 'user',
      handler: ({ params, body }) => {
        const a = must(q('SELECT * FROM hospital_advances WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        if (body.done !== undefined) {
          const when = body.done ? (body.done_date ? date(body.done_date, '확인 날짜') : todayKST()) : null;
          q('UPDATE hospital_advances SET done = ?, done_date = ? WHERE id = ?').run(flag(body.done), when, a.id);
        }
        if (body.item !== undefined || body.qty !== undefined || body.date !== undefined) {
          q('UPDATE hospital_advances SET date = ?, item = ?, qty = ? WHERE id = ?').run(
            body.date !== undefined ? date(body.date) : a.date,
            body.item !== undefined ? str(body.item, '품목', { required: true }) : a.item,
            body.qty !== undefined ? money(body.qty, '수량') : a.qty, a.id,
          );
        }
        audit(db, 'advance.update', `${a.id} ${JSON.stringify(body)}`);
        return { body: { ok: true } };
      },
    },
    {
      method: 'DELETE', path: '/api/advances/:id', access: 'user',
      handler: ({ params }) => {
        softDelete('hospital_advances', id(params.id));
        return { body: { ok: true } };
      },
    },
    {
      method: 'POST', path: '/api/hospitals/:id/entries', access: 'user',
      handler: ({ params, body }) => {
        const h = hospital(params.id);
        const kind = body.kind;
        const row = { date: date(body.date), kind, item: '', qty: null, original: null, discount: null, billed: 0, paid: 0 };
        if (kind === 'rx') {
          // 처방조제약: 판매금액(original)과 할인액을 입력하면 외상액 = 판매금액 − 할인액.
          row.item = str(body.item, '환자명', { required: true });
          row.original = money(body.original, '원래 금액');
          row.discount = money(body.discount, '할인액', { blank: 0 }); // 자동 할인은 없다. 할인액은 직접 입력하고, 비우면 할인 없음
          if (row.discount > row.original) throw new HttpError(400, '할인액이 원래 금액보다 클 수 없습니다');
          row.billed = row.original - row.discount;
        } else if (kind === 'otc') {
          // 일반의약품: 단가표에서 고르면 단가 × 수량. 단가표에 없으면 외상액을 직접 입력한다.
          row.qty = money(body.qty, '수량', { blank: 1 });
          if (body.product_id) {
            const p = must(q('SELECT * FROM hospital_products WHERE id = ?').get(id(body.product_id)));
            row.item = str(body.item, '품목') || p.name;
            row.billed = body.billed !== undefined && body.billed !== '' ? money(body.billed, '외상액') : p.price * row.qty;
          } else {
            row.item = str(body.item, '품목', { required: true });
            row.billed = money(body.billed, '외상액');
          }
        } else if (kind === 'payment') {
          row.item = str(body.item, '내용') || '결제';
          row.paid = money(body.paid, '결제액');
        } else if (kind === 'adjust') {
          row.item = str(body.item, '내용') || '조정';
          row.billed = money(body.billed, '조정 금액', { signed: true });
        } else {
          throw new HttpError(400, '구분이 올바르지 않습니다');
        }
        const r = q(`INSERT INTO hospital_entries (hospital_id, date, kind, item, qty, original, discount, billed, paid)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(h.id, row.date, row.kind, row.item, row.qty, row.original, row.discount, row.billed, row.paid);
        audit(db, 'hospital.entry', `${h.name} ${kind} ${row.date} ${row.billed} ${row.paid}`);
        return { status: 201, body: { id: Number(r.lastInsertRowid), billed: row.billed } };
      },
    },
    {
      // 입력한 병원 외상 줄 고치기: 줄 종류에 맞는 칸만 고칠 수 있다 (처방조제약은 판매금액·할인액을 고치면 외상액이 다시 계산된다)
      method: 'PATCH', path: '/api/hospital-entries/:id', access: 'user',
      handler: ({ params, body }) => tx(db, () => {
        const e = must(q('SELECT * FROM hospital_entries WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        const n = { ...e };
        if (body.date !== undefined) n.date = date(body.date);
        if (body.item !== undefined) n.item = str(body.item, '환자명·품목', { max: 200 });
        if (body.qty !== undefined) {
          n.qty = money(body.qty, '수량', { optional: true });
        }
        if (body.original !== undefined || body.discount !== undefined) {
          if (e.kind !== 'rx') throw new HttpError(400, '판매금액과 할인액은 처방조제약 줄에서만 고칠 수 있습니다');
          const o = body.original !== undefined ? money(body.original, '판매금액') : e.original;
          const d = body.discount !== undefined ? money(body.discount, '할인액', { blank: 0 }) : (e.discount ?? 0);
          if (d > o) throw new HttpError(400, '할인액이 판매금액보다 클 수 없습니다');
          n.original = o;
          n.discount = d;
          n.billed = o - d;
        }
        if (body.billed !== undefined) {
          if (e.kind === 'payment') throw new HttpError(400, '결제 줄은 결제액을 고쳐 주세요');
          if (e.kind === 'rx') { // 처방조제약은 외상액 = 판매금액 − 할인액이라, 외상액을 고치면 할인액이 바뀐다
            const b = money(body.billed, '외상액');
            if (b > n.original) throw new HttpError(400, '외상액이 판매금액보다 클 수 없습니다');
            n.billed = b;
            n.discount = n.original - b;
          } else n.billed = money(body.billed, '외상액', { signed: e.kind === 'adjust' });
        }
        if (body.paid !== undefined) {
          if (e.kind !== 'payment') throw new HttpError(400, '결제액은 결제 줄에서만 고칠 수 있습니다');
          n.paid = money(body.paid, '결제액');
        }
        q(`UPDATE hospital_entries SET date = ?, item = ?, qty = ?, original = ?, discount = ?, billed = ?, paid = ? WHERE id = ?`)
          .run(n.date, n.item, n.qty, n.original, n.discount, n.billed, n.paid, e.id);
        audit(db, 'hospital.entry.update', `${e.id} ${JSON.stringify(body)}`);
        return { body: { ok: true } };
      }),
    },
    {
      method: 'DELETE', path: '/api/hospital-entries/:id', access: 'user',
      handler: ({ params }) => {
        const rowId = id(params.id);
        softDelete('hospital_entries', rowId);
        audit(db, 'hospital.entry.delete', String(rowId));
        return { body: { ok: true } };
      },
    },
    {
      method: 'GET', path: '/api/hospital-products', access: 'user',
      handler: () => ({ body: q('SELECT id, name, price FROM hospital_products ORDER BY name').all() }),
    },
    {
      method: 'POST', path: '/api/hospital-products', access: 'user',
      handler: ({ body }) => uniqueName(() => {
        const r = q('INSERT INTO hospital_products (name, price) VALUES (?, ?)')
          .run(str(body.name, '제품명', { required: true, max: 80 }), money(body.price, '단가'));
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      }),
    },
    {
      method: 'PATCH', path: '/api/hospital-products/:id', access: 'user',
      handler: ({ params, body }) => uniqueName(() => {
        const p = must(q('SELECT * FROM hospital_products WHERE id = ?').get(id(params.id)));
        q('UPDATE hospital_products SET name = ?, price = ? WHERE id = ?').run(
          body.name !== undefined ? str(body.name, '제품명', { required: true, max: 80 }) : p.name,
          body.price !== undefined ? money(body.price, '단가') : p.price, p.id,
        );
        return { body: { ok: true } };
      }),
    },
    {
      method: 'DELETE', path: '/api/hospital-products/:id', access: 'user',
      handler: ({ params }) => {
        q('DELETE FROM hospital_products WHERE id = ?').run(id(params.id));
        return { body: { ok: true } };
      },
    },

    // ===== 환자 외상 ==========================================================
    {
      // 한 줄이 외상 한 건이다. 오래된 순서이고, status: open(미완불, 기본) | paid(완불 내역) | all.
      // 건수와 합계는 검색과 상관없이 전체 미완불 기준이다.
      method: 'GET', path: '/api/credits', access: 'user',
      handler: ({ query }) => {
        const today = todayKST();
        const overdueDays = getSetting(db, 'overdue_days');
        const status = query.get('status');
        const where = status === 'all' ? '' : status === 'paid' ? 'AND paid = 1' : 'AND paid = 0';
        const search = (query.get('q') || '').trim();
        let rows = q(`SELECT id, date, name, rrn_front, phone, content, amount, memo_done, paid, paid_date, note
          FROM credits WHERE deleted_at IS NULL ${where} ORDER BY date, id`).all();
        if (search) rows = rows.filter((r) => r.name.includes(search) || r.rrn_front.includes(search));
        const open = q('SELECT date, amount FROM credits WHERE deleted_at IS NULL AND paid = 0').all();
        return {
          body: {
            items: rows.map((r) => creditRow(r, today, overdueDays)),
            overdueDays,
            totalOpen: open.reduce((s, r) => s + r.amount, 0),
            openCount: open.length,
            overdueCount: open.filter((r) => daysBetween(r.date, today) >= overdueDays).length,
          },
        };
      },
    },
    {
      method: 'POST', path: '/api/credits', access: 'user',
      handler: ({ body }) => {
        const rrn = str(body.rrn_front, '주민번호 앞자리', { max: 6 });
        if (rrn && !/^\d{6}$/.test(rrn)) throw new HttpError(400, '주민번호 앞자리는 숫자 6자리입니다');
        const phone = str(body.phone, '연락처', { max: 20 });
        if (phone && !/^[0-9+\-() ]+$/.test(phone)) throw new HttpError(400, '연락처는 숫자와 - 만 쓸 수 있습니다');
        const amount = money(body.amount, '외상액');
        if (amount === 0) throw new HttpError(400, '외상액은 0보다 커야 합니다');
        const r = q(`INSERT INTO credits (date, name, rrn_front, phone, content, amount, memo_done, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          date(body.date), str(body.name, '환자명', { required: true, max: 60 }), rrn, phone,
          str(body.content, '외상 내용'), amount, flag(body.memo_done), str(body.note, '비고'),
        );
        audit(db, 'credit.create', `${body.name} ${amount}`);
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      },
    },
    {
      method: 'PATCH', path: '/api/credits/:id', access: 'user',
      handler: ({ params, body }) => {
        const c = must(q('SELECT * FROM credits WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        if (body.memo_done !== undefined) q('UPDATE credits SET memo_done = ? WHERE id = ?').run(flag(body.memo_done), c.id);
        if (body.paid !== undefined) {
          const when = body.paid ? (body.paid_date ? date(body.paid_date, '완불 날짜') : todayKST()) : null;
          q('UPDATE credits SET paid = ?, paid_date = ? WHERE id = ?').run(flag(body.paid), when, c.id);
        }
        if (body.amount !== undefined) q('UPDATE credits SET amount = ? WHERE id = ?').run(money(body.amount, '외상액'), c.id);
        if (body.note !== undefined) q('UPDATE credits SET note = ? WHERE id = ?').run(str(body.note, '비고'), c.id);
        if (body.date !== undefined) q('UPDATE credits SET date = ? WHERE id = ?').run(date(body.date), c.id);
        if (body.name !== undefined) q('UPDATE credits SET name = ? WHERE id = ?').run(str(body.name, '환자명', { required: true, max: 60 }), c.id);
        if (body.rrn_front !== undefined) {
          const rrn = str(body.rrn_front, '주민번호 앞자리', { max: 6 });
          if (rrn && !/^\d{6}$/.test(rrn)) throw new HttpError(400, '주민번호 앞자리는 숫자 6자리입니다');
          q('UPDATE credits SET rrn_front = ? WHERE id = ?').run(rrn, c.id);
        }
        if (body.content !== undefined) q('UPDATE credits SET content = ? WHERE id = ?').run(str(body.content, '외상 내용'), c.id);
        if (body.phone !== undefined) {
          const phone = str(body.phone, '연락처', { max: 20 });
          if (phone && !/^[0-9+\-() ]+$/.test(phone)) throw new HttpError(400, '연락처는 숫자와 - 만 쓸 수 있습니다');
          q('UPDATE credits SET phone = ? WHERE id = ?').run(phone, c.id);
        }
        audit(db, 'credit.update', `${c.name} ${JSON.stringify(body)}`);
        return { body: { ok: true } };
      },
    },
    {
      method: 'DELETE', path: '/api/credits/:id', access: 'user',
      handler: ({ params }) => {
        const rowId = id(params.id);
        softDelete('credits', rowId);
        audit(db, 'credit.delete', String(rowId));
        return { body: { ok: true } };
      },
    },

    // ===== 고객 응대(CS) ======================================================
    {
      // status: open(처리 중, 기본) | done(완료 내역) | all(전체: 처리 중이 먼저, 그다음 완료). category로 종류를 걸러 볼 수 있다.
      // 건수는 검색·종류와 상관없이 전체 기준이다. 처리 중인 건은 약속일이 빠른 순서로 보여 준다.
      method: 'GET', path: '/api/cs', access: 'user',
      handler: ({ query }) => {
        const today = todayKST();
        const status = query.get('status');
        const category = query.get('category') || '';
        const year = query.get('year') || '';
        if (year && !/^\d{4}$/.test(year)) throw new HttpError(400, '연도 형식이 올바르지 않습니다');
        const search = (query.get('q') || '').trim();
        let rows = q(`SELECT id, date, category, name, phone, birth, content, due_date, done, done_date, result
          FROM cs_cases WHERE deleted_at IS NULL ${status === 'all' ? '' : status === 'done' ? 'AND done = 1' : 'AND done = 0'}
          ORDER BY done, CASE WHEN done = 0 THEN COALESCE(due_date, '9999-12-31') END, CASE WHEN done = 1 THEN done_date END DESC, date, id`).all();
        if (category) rows = rows.filter((r) => r.category === category);
        if (year) rows = rows.filter((r) => r.date.startsWith(`${year}-`)); // 접수일 기준 연도
        if (search) rows = rows.filter((r) => r.name.includes(search) || r.content.includes(search) || r.phone.includes(search) || (r.birth && r.birth.includes(search.replace(/\D/g, '') || '\0')));
        const open = q('SELECT category, due_date FROM cs_cases WHERE deleted_at IS NULL AND done = 0').all();
        const count = (c) => open.filter((r) => r.category === c).length;
        return {
          body: {
            items: rows.map((r) => ({ ...r, late: !r.done && !!r.due_date && r.due_date < today })),
            counts: {
              open: open.length, done: q('SELECT COUNT(*) AS n FROM cs_cases WHERE deleted_at IS NULL AND done = 1').get().n,
              side_effect: count('side_effect'), refund: count('refund'), reservation: count('reservation'), order: count('order'), other: count('other'),
              late: open.filter((r) => r.due_date && r.due_date < today).length,
            },
            years: q("SELECT DISTINCT substr(date, 1, 4) AS y FROM cs_cases WHERE deleted_at IS NULL ORDER BY y DESC").all().map((r) => r.y),
          },
        };
      },
    },
    {
      method: 'POST', path: '/api/cs', access: 'user',
      handler: ({ body }) => {
        const r = q(`INSERT INTO cs_cases (date, category, name, phone, birth, content, due_date, result)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          date(body.date), csCategory(body.category), str(body.name, '고객 이름', { required: true, max: 60 }),
          csPhone(body.phone), csBirth(body.birth), str(body.content, '내용', { max: 500 }),
          body.due_date ? date(body.due_date, '약속 날짜') : null, str(body.result, '처리 결과', { max: 500 }),
        );
        audit(db, 'cs.create', `${body.name} ${body.category}`);
        return { status: 201, body: { id: Number(r.lastInsertRowid) } };
      },
    },
    {
      method: 'PATCH', path: '/api/cs/:id', access: 'user',
      handler: ({ params, body }) => {
        const c = must(q('SELECT * FROM cs_cases WHERE id = ? AND deleted_at IS NULL').get(id(params.id)));
        if (body.category !== undefined) q('UPDATE cs_cases SET category = ? WHERE id = ?').run(csCategory(body.category), c.id);
        if (body.date !== undefined) q('UPDATE cs_cases SET date = ? WHERE id = ?').run(date(body.date), c.id);
        if (body.name !== undefined) q('UPDATE cs_cases SET name = ? WHERE id = ?').run(str(body.name, '고객 이름', { required: true, max: 60 }), c.id);
        if (body.phone !== undefined) q('UPDATE cs_cases SET phone = ? WHERE id = ?').run(csPhone(body.phone), c.id);
        if (body.birth !== undefined) q('UPDATE cs_cases SET birth = ? WHERE id = ?').run(csBirth(body.birth), c.id);
        if (body.content !== undefined) q('UPDATE cs_cases SET content = ? WHERE id = ?').run(str(body.content, '내용', { max: 500 }), c.id);
        if (body.result !== undefined) q('UPDATE cs_cases SET result = ? WHERE id = ?').run(str(body.result, '처리 결과', { max: 500 }), c.id);
        if (body.due_date !== undefined) q('UPDATE cs_cases SET due_date = ? WHERE id = ?').run(body.due_date ? date(body.due_date, '약속 날짜') : null, c.id);
        if (body.done !== undefined && flag(body.done) !== c.done) {
          const when = body.done ? (body.done_date ? date(body.done_date, '완료 날짜') : todayKST()) : null;
          q('UPDATE cs_cases SET done = ?, done_date = ? WHERE id = ?').run(flag(body.done), when, c.id);
        }
        audit(db, 'cs.update', `${c.name} ${JSON.stringify(body)}`);
        return { body: { ok: true } };
      },
    },
    {
      method: 'DELETE', path: '/api/cs/:id', access: 'user',
      handler: ({ params }) => {
        const rowId = id(params.id);
        softDelete('cs_cases', rowId);
        audit(db, 'cs.delete', String(rowId));
        return { body: { ok: true } };
      },
    },

    // ===== 휴지통 · 백업 · 내보내기 ===============================================
    {
      method: 'GET', path: '/api/trash', access: 'user',
      handler: () => {
        const items = Object.entries(TRASH).flatMap(([table, t]) =>
          q(t.sql).all().map((r) => ({ table, id: r.id, label: r.label, date: r.date, deleted_at: r.deleted_at })));
        items.sort((a, b) => b.deleted_at.localeCompare(a.deleted_at));
        return { body: items };
      },
    },
    {
      method: 'POST', path: '/api/trash/restore', access: 'user',
      handler: ({ body }) => tx(db, () => {
        const table = body.table;
        if (!Object.hasOwn(TRASH, table)) throw new HttpError(400, '종류가 올바르지 않습니다');
        const row = must(q(`SELECT deleted_at FROM ${table} WHERE id = ? AND deleted_at IS NOT NULL`).get(id(body.id)));
        q(`UPDATE ${table} SET deleted_at = NULL WHERE id = ?`).run(id(body.id));
        if (table === 'vendor_returns') {
          q('UPDATE vendor_entries SET deleted_at = NULL WHERE return_id = ? AND deleted_at = ?').run(id(body.id), row.deleted_at);
        }
        audit(db, 'trash.restore', `${table} ${body.id}`);
        return { body: { ok: true } };
      }),
    },
    {
      method: 'GET', path: '/api/backup', access: 'user',
      handler: () => backupDownload('backup'),
    },
    {
      // GitHub Actions 같은 외부 자동 백업이 받아 가는 주소. 로그인 대신 BACKUP_TOKEN(서버 비밀값)으로만 열린다.
      method: 'GET', path: '/api/backup/export', access: 'token',
      handler: () => backupDownload('backup.export'),
    },
    {
      // 설정 화면에 보여 줄 백업 현황: 서버 안 자동 백업(최근 날짜·개수)과 마지막으로 외부에서 받아 간 시각
      method: 'GET', path: '/api/backup/status', access: 'user',
      handler: () => {
        const last = q("SELECT at FROM audit_log WHERE action = 'backup.export' ORDER BY id DESC LIMIT 1").get();
        return { body: {
          auto: ctx.backupDir ? backupStatus(ctx.backupDir) : null,
          externalEnabled: Boolean(ctx.backupExternal),
          lastExport: last ? `${last.at.replace(' ', 'T')}Z` : null,
        } };
      },
    },
    {
      method: 'GET', path: '/api/export/vendors.csv', access: 'user',
      handler: () => {
        const rows = q(`SELECT v.name, e.date, e.kind, e.description, e.qty, e.amount FROM vendor_entries e
          JOIN vendors v ON v.id = e.vendor_id WHERE e.deleted_at IS NULL ORDER BY v.name, e.date, e.id`).all();
        const label = { purchase: '입고', payment: '결제', return: '반품', adjust: '조정' };
        return csvResult(`제약회사장부-${todayKST()}.csv`, csv(['제약회사', '날짜', '구분', '품목', '수량', '금액'],
          rows.map((r) => [r.name, formatDate(r.date), label[r.kind], r.description, r.qty, r.amount])));
      },
    },
    {
      method: 'GET', path: '/api/export/hospitals.csv', access: 'user',
      handler: () => {
        const rows = q(`SELECT h.name, e.date, e.kind, e.item, e.qty, e.original, e.discount, e.billed, e.paid FROM hospital_entries e
          JOIN hospitals h ON h.id = e.hospital_id WHERE e.deleted_at IS NULL ORDER BY h.name, e.date, e.id`).all();
        const label = { rx: '처방조제약', otc: '일반의약품', payment: '결제', adjust: '조정' };
        return csvResult(`병원외상장부-${todayKST()}.csv`, csv(['병원', '날짜', '구분', '환자명·품목', '수량', '원래금액', '할인액', '외상액', '결제액'],
          rows.map((r) => [r.name, formatDate(r.date), label[r.kind], r.item, r.qty, r.original, r.discount, r.billed, r.paid])));
      },
    },
    {
      method: 'GET', path: '/api/export/credits.csv', access: 'user',
      handler: () => {
        const rows = q(`SELECT date, name, rrn_front, phone, content, amount, memo_done, paid, paid_date, note
          FROM credits WHERE deleted_at IS NULL ORDER BY date, id`).all();
        return csvResult(`환자외상장부-${todayKST()}.csv`, csv(
          ['날짜', '환자명', '주민번호 앞자리', '연락처', '외상 내용', '외상액', '메모장 작성', '완불', '완불 날짜', '비고'],
          rows.map((r) => [formatDate(r.date), r.name, r.rrn_front, r.phone, r.content, r.amount,
            r.memo_done ? 'O' : '', r.paid ? 'O' : '', formatDate(r.paid_date), r.note])));
      },
    },
  ];
}


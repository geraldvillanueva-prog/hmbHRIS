const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { WebSocketServer } = require('ws');
const multer = require('multer');
// ── lib/audit.js and lib/backup.js are INLINED below so this file is self-contained (deploy = replace this one file).
// ── Their source of truth is lib/ in the repo (also used by scripts/); keep them in step if you edit either.
const { createAudit } = (function () {
  const module = { exports: {} }; const exports = module.exports;
// ─────────────────────────────────────────────────────────────────────────────────────────────
// HMB HRIS — AUDIT TRAIL
//
// Answers "who changed what, when, and from where?" for everything that changes data.
//   • Every successful (or refused) change request is recorded automatically, so routes added in future are covered too.
//   • Important cases add DETAIL events with before/after values (leave balances, payroll, salary and profile edits).
//   • The log is append-only (SQLite triggers refuse UPDATE/DELETE) and hash-chained: each row's hash covers the row
//     and the previous row's hash, so altering or removing a row later is detectable (see verify()).
//   • Passwords, tokens, signatures and API keys are never written.
// ─────────────────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const als = new AsyncLocalStorage();
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Anything whose NAME looks like a secret is replaced before it can reach the log.
const SECRET_KEY = /pass(word|wd)?|secret|token|signature|(^|_)sig(_|$)|prepsig|apprsig|api[_-]?key|authorization|cookie|^key$|private/i;
const MAX_STR = 240;

function redact(v, depth = 0) {
  if (v == null) return v;
  if (typeof v === 'string') return v.length > MAX_STR ? v.slice(0, 120) + '…[' + v.length + ' chars]' : v;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (depth >= 5) return '[…]';
  if (Array.isArray(v)) {
    const out = v.slice(0, 30).map(x => redact(x, depth + 1));
    if (v.length > 30) out.push('…+' + (v.length - 30) + ' more');
    return out;
  }
  if (typeof v === 'object') {
    const out = {}; let n = 0;
    for (const [k, val] of Object.entries(v)) {
      if (++n > 60) { out['…'] = '+more keys'; break; }
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(val, depth + 1);
    }
    return out;
  }
  return String(v);
}

// Request fields that are safe and useful to keep when a route adds no detail of its own (nothing else from a body is kept).
const PICK = ['username', 'role', 'name', 'period', 'year', 'status', 'type', 'empId', 'employee_id', 'employeeId', 'employee_ids', 'from', 'to',
  'days', 'pay', 'halfDay', 'title', 'position', 'department', 'amount', 'all_active', 'reason', 'remarks'];
function pickInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const out = {};
  for (const k of PICK) if (body[k] !== undefined) out[k] = body[k];
  return Object.keys(out).length ? redact(out) : undefined;
}

// ── Human labels and categories ──────────────────────────────────────────────────────────────
const LABELS = {
  'POST /api/login': 'Signed in', 'POST /api/logout': 'Signed out', 'POST /api/change-password': 'Own password changed',
  'POST /api/users': 'User account created', 'PUT /api/users/:id/password': 'Password reset by admin', 'DELETE /api/users/:id': 'User account deleted',
  'PUT /api/users/:id/role': 'User role changed', 'POST /api/supervisor/:userId/subordinates': 'Supervisor assignment added', 'DELETE /api/supervisor/:userId/subordinates/:empId': 'Supervisor assignment removed',
  'POST /api/employees': 'Employee created', 'PUT /api/employees/:id': 'Employee profile saved', 'DELETE /api/employees/:id': 'Employee deleted',
  'POST /api/employees/:id/deactivate': 'Employee deactivated / reactivated', 'PUT /api/employees/:id/location-policy': 'Employee location policy changed',
  'POST /api/leave/file': 'Leave filed (by employee)', 'POST /api/leave': 'Leave filed (by admin/HR)', 'PUT /api/leave/:id': 'Leave updated / reviewed', 'DELETE /api/leave/:id': 'Leave deleted',
  'PUT /api/my/leaves/:id': 'Leave reviewed by supervisor', 'PUT /api/my/overtime/:id': 'Overtime reviewed', 'POST /api/timelogs/ot-request': 'Overtime requested', 'DELETE /api/leave/mine/:id': 'Leave cancelled by employee',
  'POST /api/leave-credits': 'Leave credit added', 'POST /api/leave-credits/:id/void': 'Leave credit voided',
  'POST /api/attendance': 'Payroll saved', 'POST /api/payslips': 'Payslip sent', 'POST /api/payslip-approvals': 'Payslip approval recorded', 'DELETE /api/payslip-approvals/:period': 'Payslip approval removed',
  'POST /api/timelogs': 'Time log punch filed by admin/HR', 'PATCH /api/timelogs/:id': 'Time log edited',
  'POST /api/settings': 'Settings changed', 'POST /api/shifts': 'Shift created', 'PUT /api/shifts/:id': 'Shift changed', 'DELETE /api/shifts/:id': 'Shift deleted',
  'POST /api/backups': 'Database backup created', 'POST /api/thirteenth/:year': '13th month tracker created', 'DELETE /api/thirteenth/:year': '13th month tracker deleted',
  'PUT /api/thirteenth/:year/columns': '13th month payroll dates changed', 'POST /api/thirteenth/:year/employees': '13th month employees added', 'PUT /api/thirteenth/:year/bulk': '13th month amounts saved',
  'PUT /api/thirteenth/rows/:id': '13th month row edited', 'DELETE /api/thirteenth/rows/:id': '13th month row removed', 'PUT /api/thirteenth/rows/:id/sent': '13th month payslip emailed', 'PUT /api/thirteenth/rows/:id/summary-sent': '13th month summary emailed',
  'POST /api/performance': 'Evaluation saved', 'DELETE /api/performance/:id': 'Evaluation deleted', 'POST /api/disciplinary': 'Disciplinary record added',
  'PUT /api/disciplinary/:id': 'Disciplinary record changed', 'DELETE /api/disciplinary/:id': 'Disciplinary record deleted'
};
function categoryFor(route) {
  const seg = (String(route).split('/')[2] || '').toLowerCase();
  if (['login', 'logout', 'users', 'supervisor', 'change-password'].includes(seg)) return 'accounts';
  if (['leave', 'leave-credits'].includes(seg) || /\/my\/leaves/.test(route)) return 'leave';
  if (['attendance', 'payslips', 'payslip-approvals', 'thirteenth'].includes(seg)) return 'payroll';
  if (['employees', 'shifts', 'benefit-types'].includes(seg)) return 'employee';
  if (seg === 'timelogs') return 'timelogs';
  if (seg === 'settings') return 'settings';
  if (seg === 'careers') return 'recruitment';
  if (seg === 'announcements' || seg === 'announcement-attachments') return 'announcements';
  if (['performance', 'disciplinary', 'evr-submissions'].includes(seg)) return 'records';
  if (['backups', 'audit', 'export'].includes(seg)) return 'system';
  return 'other';
}
function labelFor(method, route) {
  const key = method + ' ' + route;
  if (LABELS[key]) return LABELS[key];
  const noun = String(route).split('/').filter(s => s && s !== 'api' && !s.startsWith(':')).join(' ').replace(/-/g, ' ');
  const verb = { POST: 'Saved', PUT: 'Changed', PATCH: 'Changed', DELETE: 'Deleted' }[method] || method;
  return verb + ': ' + noun;
}
// Clock punches are ordinary frequent data (the time log itself is the record), so they are not audited one by one.
const SKIP = new Set(['POST /api/timelogs/timein', 'POST /api/timelogs/lunch-out', 'POST /api/timelogs/lunch-in', 'POST /api/timelogs/merienda-out',
  'POST /api/timelogs/merienda-in', 'POST /api/timelogs/timeout', 'POST /api/timelogs/ot-in', 'POST /api/timelogs/ot-out', 'POST /api/login']);   // login is recorded explicitly (success AND failure)

// ── hash chain ───────────────────────────────────────────────────────────────────────────────
const FIELDS = ['at', 'request_id', 'actor_id', 'actor_name', 'actor_role', 'ip', 'method', 'route', 'category', 'action', 'result', 'status',
  'employee_id', 'employee_name', 'summary', 'details'];
function hashOf(prev, row) {
  const h = crypto.createHash('sha256');
  h.update(String(prev || 'GENESIS'));
  for (const f of FIELDS) h.update('\u241F' + f + '=' + (row[f] == null ? '' : String(row[f])));
  return h.digest('hex');
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;      // stop spreadsheet formula injection from user-typed text
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function createAudit(db, opts = {}) {
  const nameOf = (id) => { try { const r = db.prepare('SELECT name FROM employees WHERE id=?').get(id); return r ? r.name : null; } catch (e) { return null; } };

  function init() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        request_id TEXT, actor_id INTEGER, actor_name TEXT, actor_role TEXT, ip TEXT,
        method TEXT, route TEXT, category TEXT, action TEXT NOT NULL,
        result TEXT DEFAULT 'ok', status INTEGER,
        employee_id INTEGER, employee_name TEXT,
        summary TEXT, details TEXT,
        prev_hash TEXT, hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
      CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_name);
      CREATE INDEX IF NOT EXISTS idx_audit_cat ON audit_log(category);
      CREATE INDEX IF NOT EXISTS idx_audit_emp ON audit_log(employee_id);
      CREATE INDEX IF NOT EXISTS idx_audit_req ON audit_log(request_id);
      -- append-only: a bug (or an injected statement) cannot edit or erase history through the application
      CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
    `);
  }

  const lastHashStmt = () => db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
  function record(row) {
    // Build the COMPLETE row (defaults applied) first, so what is hashed is exactly what is stored.
    const full = { request_id: null, actor_id: null, actor_name: null, actor_role: null, ip: null, method: null, route: null, category: null,
                   result: 'ok', status: null, employee_id: null, employee_name: null, summary: null, details: null, ...row };
    full.at = full.at || new Date().toISOString();
    if (full.details != null && typeof full.details !== 'string') full.details = JSON.stringify(full.details);
    const tx = db.transaction(() => {
      const last = lastHashStmt().get();
      const prev = last ? last.hash : 'GENESIS';
      const hash = hashOf(prev, full);
      const r = db.prepare(`INSERT INTO audit_log (at,request_id,actor_id,actor_name,actor_role,ip,method,route,category,action,result,status,employee_id,employee_name,summary,details,prev_hash,hash)
        VALUES (@at,@request_id,@actor_id,@actor_name,@actor_role,@ip,@method,@route,@category,@action,@result,@status,@employee_id,@employee_name,@summary,@details,@prev_hash,@hash)`)
        .run({ ...full, prev_hash: prev, hash });
      return r.lastInsertRowid;
    });
    return tx();
  }

  function actorFrom(req) {
    const u = req && req.session && req.session.user;
    return u ? { id: u.id, name: u.username, role: u.role } : null;
  }
  function ipFrom(req) {
    if (!req) return null;
    const xff = req.headers && req.headers['x-forwarded-for'];
    return (xff ? String(xff).split(',')[0].trim() : (req.socket && req.socket.remoteAddress)) || null;
  }

  // A detail event (before/after values etc.). Actor and request id come from the request that is being handled.
  function event(e) {
    try {
      const st = als.getStore();
      const actor = e.actor || (st && st.actor) || { id: null, name: 'system', role: 'system' };
      const empId = e.employeeId != null ? e.employeeId : null;
      return record({
        request_id: st ? st.reqId : null, actor_id: actor.id, actor_name: actor.name, actor_role: actor.role, ip: st ? st.ip : null,
        method: st ? st.method : null, route: st ? st.route : null, category: e.category || 'other', action: e.action,
        result: e.result || 'ok', status: e.status || null, employee_id: empId, employee_name: e.employeeName || (empId != null ? nameOf(empId) : null),
        summary: e.summary || null, details: e.details != null ? redact(e.details) : null
      });
    } catch (err) { console.error('[audit] could not write event:', err.message); return null; }
  }
  // Add context to the request being handled (merged into its automatic row).
  function note(n) {
    const st = als.getStore(); if (!st) return;
    if (n.employeeId != null) st.extra.employeeId = n.employeeId;
    if (n.summary) st.extra.summary = n.summary;
    if (n.action) st.extra.action = n.action;
    if (n.details) st.extra.details = Object.assign(st.extra.details || {}, n.details);
  }

  function middleware() {
    return (req, res, next) => {
      const st = { reqId: crypto.randomBytes(6).toString('hex'), actor: actorFrom(req), ip: ipFrom(req), method: req.method, route: null, extra: {}, body: null, done: false };
      const run = () => { if (st.done) return; st.done = true; try { finalize(req, res, st); } catch (e) { console.error('[audit] could not log request:', e.message); } };
      // Written BEFORE the reply goes out, so the log can never lag behind what the user was told (and survives a crash right after).
      const origJson = res.json.bind(res);
      res.json = (b) => { st.body = b; run(); return origJson(b); };
      res.on('finish', run);                    // replies that are not JSON (downloads etc.) are still captured
      als.run(st, next);
    };
  }
  function finalize(req, res, st) {
    if (!MUTATING.has(req.method)) return;
    const routePath = (req.route && req.route.path) || String(req.originalUrl || req.url).split('?')[0].replace(/\/+$/, '').replace(/\/\d+(?=\/|$)/g, '/:id');
    const key = req.method + ' ' + routePath;
    if (SKIP.has(key)) return;
    const code = res.statusCode;
    if (code === 401 || code === 404) return;                      // signed-out / unknown URL: noise, not activity
    if (!st.actor) return;                                         // nobody was signed in (scanners, bots, expired sessions): not activity
    const body = st.body, failed = code >= 400 || (body && body.success === false);
    const result = code === 403 ? 'denied' : (code >= 500 ? 'error' : (failed ? 'failed' : 'ok'));
    const actor = st.actor || actorFrom(req) || { id: null, name: 'anonymous', role: null };
    const params = req.params && Object.keys(req.params).length ? req.params : undefined;
    const empId = st.extra.employeeId != null ? st.extra.employeeId
      : (params && /\/employees\/:id/.test(routePath) ? +params.id
      : (req.body && (req.body.empId || req.body.employee_id || req.body.employeeId)) || null);
    const details = Object.assign({}, params ? { params } : {}, pickInput(req.body) ? { input: pickInput(req.body) } : {}, st.extra.details || {});
    if (failed && body && body.error) details.error = String(body.error).slice(0, 200);
    const action = st.extra.action || labelFor(req.method, routePath);
    record({
      request_id: st.reqId, actor_id: actor.id, actor_name: actor.name, actor_role: actor.role, ip: st.ip,
      method: req.method, route: routePath, category: categoryFor(routePath), action: result === 'denied' ? action + ' — REFUSED' : action,
      result, status: code, employee_id: empId || null, employee_name: empId ? nameOf(+empId) : null,
      summary: st.extra.summary || (result === 'ok' ? null : (details.error || ('HTTP ' + code))),
      details: Object.keys(details).length ? JSON.stringify(redact(details)) : null
    });
  }

  // ── reading ──
  function where(f) {
    const w = [], a = {};
    if (f.from) { w.push('at >= @from'); a.from = new Date(f.from).toISOString(); }
    if (f.to) { w.push('at <= @to'); a.to = new Date(f.to).toISOString(); }
    if (f.actor) { w.push('actor_name = @actor'); a.actor = f.actor; }
    if (f.category) { w.push('category = @category'); a.category = f.category; }
    if (f.result) { w.push('result = @result'); a.result = f.result; }
    if (f.employee_id) { w.push('employee_id = @eid'); a.eid = +f.employee_id; }
    if (f.request_id) { w.push('request_id = @rid'); a.rid = f.request_id; }
    if (f.q) { w.push("(action LIKE @q ESCAPE '\\' OR summary LIKE @q ESCAPE '\\' OR employee_name LIKE @q ESCAPE '\\' OR actor_name LIKE @q ESCAPE '\\' OR details LIKE @q ESCAPE '\\')"); a.q = '%' + String(f.q).replace(/[\\%_]/g, m => '\\' + m) + '%'; }
    return { sql: w.length ? 'WHERE ' + w.join(' AND ') : '', args: a };
  }
  const shape = (r) => ({ id: r.id, at: r.at, requestId: r.request_id, actor: r.actor_name, role: r.actor_role, ip: r.ip, method: r.method, route: r.route,
    category: r.category, action: r.action, result: r.result, status: r.status, employeeId: r.employee_id, employeeName: r.employee_name,
    summary: r.summary, details: r.details ? safeParse(r.details) : null });
  function safeParse(s) { try { return JSON.parse(s); } catch (e) { return s; } }
  function query(f = {}) {
    const { sql, args } = where(f);
    const limit = Math.min(Math.max(parseInt(f.limit) || 50, 1), 500), offset = Math.max(parseInt(f.offset) || 0, 0);
    const total = db.prepare(`SELECT COUNT(*) c FROM audit_log ${sql}`).get(args).c;
    const rows = db.prepare(`SELECT * FROM audit_log ${sql} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`).all(args).map(shape);
    return { total, rows, limit, offset };
  }
  function facets() {
    return {
      actors: db.prepare('SELECT DISTINCT actor_name FROM audit_log WHERE actor_name IS NOT NULL ORDER BY actor_name').all().map(r => r.actor_name),
      categories: db.prepare('SELECT DISTINCT category FROM audit_log WHERE category IS NOT NULL ORDER BY category').all().map(r => r.category)
    };
  }
  function csv(f = {}) {
    const { sql, args } = where(f);
    const head = ['id', 'time (UTC)', 'who', 'role', 'ip', 'category', 'action', 'result', 'employee', 'summary', 'details'];
    const out = [head.join(',')];
    for (const r of db.prepare(`SELECT * FROM audit_log ${sql} ORDER BY id DESC LIMIT 20000`).iterate(args)) {
      out.push([r.id, r.at, r.actor_name, r.actor_role, r.ip, r.category, r.action, r.result, r.employee_name, r.summary, r.details].map(csvCell).join(','));
    }
    return out.join('\r\n');
  }

  // Recompute the whole chain. `anchors` are [{id, hash}] recorded elsewhere (e.g. in backup manifests): they catch the one thing a
  // chain alone cannot — rows deleted from the END of the log.
  function verify(anchors = []) {
    let prev = 'GENESIS', checked = 0, lastId = 0;
    for (const r of db.prepare('SELECT * FROM audit_log ORDER BY id ASC').iterate()) {
      if (checked > 0 && r.id !== lastId + 1) return { ok: false, checked, badId: lastId + 1, reason: 'Entries are missing: the log jumps from #' + lastId + ' to #' + r.id };
      if (r.prev_hash !== prev) return { ok: false, checked, badId: r.id, reason: 'Entry #' + r.id + ' does not follow the previous one (an entry before it was removed or changed)' };
      if (hashOf(prev, r) !== r.hash) return { ok: false, checked, badId: r.id, reason: 'Entry #' + r.id + ' was altered after it was written' };
      prev = r.hash; lastId = r.id; checked++;
    }
    const bad = [];
    let anchored = 0;
    for (const a of anchors) {
      if (!a || !a.id) continue;
      const row = db.prepare('SELECT hash FROM audit_log WHERE id=?').get(a.id);
      if (!row) bad.push('Entry #' + a.id + ' recorded in a backup no longer exists (entries were deleted)');
      else if (row.hash !== a.hash) bad.push('Entry #' + a.id + ' no longer matches the copy in a backup');
      else anchored++;
    }
    if (bad.length) return { ok: false, checked, anchored, badId: null, reason: bad[0], problems: bad };
    return { ok: true, checked, anchored, headId: lastId };
  }
  function head() { return db.prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1').get() || null; }
  function count() { return db.prepare('SELECT COUNT(*) c FROM audit_log').get().c; }

  return { init, record, event, note, middleware, query, facets, csv, verify, head, count };
}

module.exports = { createAudit, redact, hashOf, labelFor, categoryFor, csvCell, als, SECRET_KEY };
  return module.exports;
})();
const backupLib = (function () {
  const module = { exports: {} }; const exports = module.exports;
// ─────────────────────────────────────────────────────────────────────────────────────────────
// HMB HRIS — DATABASE BACKUPS
//
// The database runs in WAL mode, so copying db/hris.db with cp/rsync/OneDrive while the server is running can silently miss
// recent changes. SQLite's online-backup API takes a consistent snapshot safely, even mid-write — that is what this uses.
// Every backup is (1) integrity-checked AS A COPY, (2) compressed, and (3) described by a small manifest recording row counts and
// the head of the audit log — so deleted history can later be detected (see lib/audit.js verify()).
// Used by the server (scheduled + "Back up now") and by scripts/backup.js (e.g. before a deploy).
// ─────────────────────────────────────────────────────────────────────────────────────────────
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const Database = require('better-sqlite3');

const TABLES = ['employees', 'users', 'leave_records', 'attendance', 'payslip_history', 'time_logs', 'audit_log'];
const NAME_RE = /^hris-\d{8}-\d{6}-[a-z0-9-]+\.db\.gz$/;
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

// Opening the copy to verify it can leave SQLite side files (-wal / -shm) next to it: remove all of them, not just the .db.
function cleanupTemp(tmp) { for (const f of [tmp, tmp + '-wal', tmp + '-shm', tmp + '-journal']) { try { fs.unlinkSync(f); } catch (_) { /* not there */ } } }

// Take a backup. Pass `db` (an open connection, used by the server) or `dbPath` (used by scripts).
async function createBackup({ db, dbPath, dir, reason = 'manual', version = '', now = new Date() }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safeReason = String(reason).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'manual';
  let base = `hris-${stamp(now)}-${safeReason}`;
  for (let n = 2; fs.existsSync(path.join(dir, base + '.db.gz')); n++) base = `hris-${stamp(now)}-${safeReason}-${n}`;   // two backups in the same second never overwrite each other
  const tmp = path.join(dir, `.${base}.tmp.db`);
  const gz = path.join(dir, base + '.db.gz');
  let src = db, own = false;
  if (!src) { src = new Database(dbPath, { readonly: true, fileMustExist: true }); own = true; }
  try { await src.backup(tmp); }
  catch (e) { cleanupTemp(tmp); throw e; }
  finally { if (own) src.close(); }

  // Verify the COPY, not the original: a backup that cannot be opened is worse than none.
  const chk = new Database(tmp, { readonly: true });
  let integrity = 'unknown'; const tables = {}; let auditHead = null;
  try {
    integrity = chk.pragma('integrity_check', { simple: true });
    for (const t of TABLES) { try { tables[t] = chk.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch (_) { /* table may not exist yet */ } }
    try { auditHead = chk.prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1').get() || null; } catch (_) {}
  } finally { chk.close(); }
  if (integrity !== 'ok') { cleanupTemp(tmp); throw new Error('The backup failed its integrity check (' + integrity + ') and was discarded.'); }

  const rawBytes = fs.statSync(tmp).size;
  try { await pipeline(fs.createReadStream(tmp), zlib.createGzip({ level: 6 }), fs.createWriteStream(gz, { mode: 0o600 })); }
  catch (e) { try { fs.unlinkSync(gz); } catch (_) {} throw e; }
  finally { cleanupTemp(tmp); }

  const manifest = { name: base + '.db.gz', createdAt: now.toISOString(), reason: safeReason, sizeBytes: fs.statSync(gz).size, rawBytes, version,
                     integrity, tables, auditHead };
  fs.writeFileSync(path.join(dir, base + '.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return manifest;
}

// Newest first. A backup without a readable manifest is still listed (from its file time) so nothing is hidden.
function listBackups(dir) {
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => NAME_RE.test(f)); } catch (_) { return []; }
  const out = files.map(f => {
    const full = path.join(dir, f);
    let m = null;
    try { m = JSON.parse(fs.readFileSync(full.replace(/\.db\.gz$/, '.json'), 'utf8')); } catch (_) {}
    const st = fs.statSync(full);
    return m ? Object.assign({}, m, { sizeBytes: st.size }) : { name: f, createdAt: st.mtime.toISOString(), reason: 'unknown', sizeBytes: st.size, integrity: 'unknown', tables: {}, auditHead: null };
  });
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

// Which backups to KEEP: the newest `keepRecent`, plus the newest one of each of the last `keepWeeks` weeks and `keepMonths` months.
// Everything else is pruned. Pure function (no file access) so the policy can be tested on its own.
function selectToKeep(list, now = new Date(), { keepRecent = 14, keepWeeks = 8, keepMonths = 6 } = {}) {
  const keep = new Set();
  const sorted = [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  sorted.slice(0, keepRecent).forEach(b => keep.add(b.name));
  const weekKey = (d) => { const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const day = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - day); return t.toISOString().slice(0, 10); };
  const monthKey = (d) => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1);
  const seenW = new Set(), seenM = new Set();
  const wOk = (d) => (now - d) / 864e5 <= keepWeeks * 7 + 7, mOk = (d) => (now - d) / 864e5 <= keepMonths * 31 + 31;
  for (const b of sorted) {                      // newest first, so the first one seen in a week/month is that week's/month's newest
    const d = new Date(b.createdAt);
    const wk = weekKey(d), mk = monthKey(d);
    if (!seenW.has(wk)) { seenW.add(wk); if (wOk(d)) keep.add(b.name); }
    if (!seenM.has(mk)) { seenM.add(mk); if (mOk(d)) keep.add(b.name); }
  }
  return keep;
}
function pruneBackups(dir, now = new Date(), policy) {
  const list = listBackups(dir);
  const keep = selectToKeep(list, now, policy);
  const removed = [];
  for (const b of list) {
    if (keep.has(b.name)) continue;
    try { fs.unlinkSync(path.join(dir, b.name)); } catch (_) {}
    try { fs.unlinkSync(path.join(dir, b.name.replace(/\.db\.gz$/, '.json'))); } catch (_) {}
    removed.push(b.name);
  }
  return removed;
}

// Run once a day, after `hour` o'clock. If a run was missed (server was down), catch up once the gap passes `maxGapHours`.
function shouldRunScheduled({ now = new Date(), lastBackupAt = null, hour = 2, minGapHours = 20, maxGapHours = 30 }) {
  if (!lastBackupAt) return true;
  const gap = (now - new Date(lastBackupAt)) / 36e5;
  if (gap >= maxGapHours) return true;
  return gap >= minGapHours && now.getHours() >= hour;
}
function nextScheduled({ now = new Date(), lastBackupAt = null, hour = 2, minGapHours = 20 }) {
  const t = new Date(now); t.setHours(hour, 0, 0, 0);
  if (t <= now) t.setDate(t.getDate() + 1);
  if (lastBackupAt) { const earliest = new Date(new Date(lastBackupAt).getTime() + minGapHours * 36e5); while (t < earliest) t.setDate(t.getDate() + 1); }
  return t;
}
function diskFreeBytes(dir) { try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch (_) { return null; } }

module.exports = { createBackup, listBackups, selectToKeep, pruneBackups, shouldRunScheduled, nextScheduled, diskFreeBytes, NAME_RE, TABLES };
  return module.exports;
})();
const { execFileSync } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── FILE UPLOAD SETUP ────────────────────────────────────────────────────────
// Declared early, before any route in the file, since several routes
// (announcement attachments, EVR submissions) depend on `upload`.
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `ann_${Date.now()}_${Math.random().toString(36).slice(2,8)}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB per file
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp|pdf|doc|docx|xls|xlsx|txt/i;
    const ext = allowed.test(path.extname(file.originalname));
    const mime = allowed.test(file.mimetype);
    if (ext || mime) return cb(null, true);
    cb(new Error('File type not allowed'));
  }
});
// Serve uploaded files (requireAuth is defined further down, but function
// declarations are hoisted, so referencing it here is safe)
// (the actual /uploads route registration is placed further down, right
// after session middleware is set up — see near app.use(sessionParser) —
// since requireAuth depends on req.session, which doesn't exist yet this
// early in the file)

// ─── GOOGLE DRIVE (careers page resume/photo storage) ────────────────────────
// Replaces Supabase Storage for the public job-application form. Uses a
// service account — see /google-drive-key.json (place the JSON key file
// downloaded from Google Cloud Console here) — uploading into a folder that
// lives in a REGULAR Google account's Drive (shared with the service
// account as Editor), since a bare service account has no storage quota of
// its own. Set the target folder's ID below once you've created and shared it.
const { google } = require('googleapis');
const GOOGLE_DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID || '163AE2bD0jpYvrywV5a1MvR_qZSeWOubk';
const GOOGLE_KEY_PATH = path.join(__dirname, 'google-drive-key.json');
let driveClient = null;
function getDriveClient() {
  if (driveClient) return driveClient;
  if (!fs.existsSync(GOOGLE_KEY_PATH)) {
    throw new Error('google-drive-key.json not found — place your service account JSON key file at the project root.');
  }
  const auth = new google.auth.GoogleAuth({
    keyFile: GOOGLE_KEY_PATH,
    scopes: ['https://www.googleapis.com/auth/drive']
  });
  driveClient = google.drive({ version: 'v3', auth });
  return driveClient;
}
// Uploads a buffer to the shared Drive folder, makes it link-viewable, and
// returns a direct-view URL. Used for both resumes and applicant photos.
async function uploadBufferToDrive(buffer, filename, mimeType) {
  const drive = getDriveClient();
  const { Readable } = require('stream');
  const stream = Readable.from(buffer);
  const file = await drive.files.create({
    requestBody: { name: filename, parents: [GOOGLE_DRIVE_FOLDER_ID] },
    media: { mimeType, body: stream },
    fields: 'id',
    supportsAllDrives: true // required for the target folder to be a Shared Drive
  });
  const fileId = file.data.id;
  // Anyone with the link can view — needed since applicants aren't Google
  // accounts admin.html can otherwise grant access to individually.
  await drive.permissions.create({
    fileId, requestBody: { role: 'reader', type: 'anyone' },
    supportsAllDrives: true
  });
  return `https://drive.google.com/uc?export=view&id=${fileId}`;
}
// Memory storage (not disk) for careers uploads — files are forwarded
// straight to Google Drive as buffers, never written to local disk.
const careersUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp|pdf|doc|docx/i;
    const ext = allowed.test(path.extname(file.originalname));
    const mime = allowed.test(file.mimetype);
    if (ext || mime) return cb(null, true);
    cb(new Error('File type not allowed'));
  }
});
// CORS — the careers page lives on GitHub Pages (a different origin than
// this server), so the browser needs explicit permission to call this API.
// Restricted to specific known origins rather than a wildcard.
const CAREERS_ALLOWED_ORIGINS = [
  'https://careers.hmbconsultancy.ph'
];
function careersCors(req, res, next) {
  const origin = req.headers.origin;
  if (origin && CAREERS_ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

// ─── HTTP + WEBSOCKET SERVER SETUP ───────────────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

// Store connected clients: Map<ws, { userId, role, employeeId, supervisorSubIds }>
const clients = new Map();

// Broadcast a punch event to all supervisors who manage the punching employee,
// and to all admin connections.
function broadcastPunch(payload) {
  for (const [ws, meta] of clients) {
    if (ws.readyState !== 1) continue; // 1 = OPEN
    const isAdmin = isAdminRole(meta.role);
    const isSupervisorOfEmployee =
      meta.role === 'supervisor' &&
      meta.supervisorSubIds &&
      meta.supervisorSubIds.includes(payload.employeeId);
    // Also echo back to the punching employee so their own portal stays live
    const isSelf = meta.employeeId === payload.employeeId;
    if (isAdmin || isSupervisorOfEmployee || isSelf) {
      ws.send(JSON.stringify(payload));
    }
  }
}

// HTTP upgrade → WebSocket (manual so we can share express-session)
server.on('upgrade', (req, socket, head) => {
  // Parse session cookie manually using express-session's store
  sessionParser(req, {}, () => {
    if (!req.session || !req.session.user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
});

// ─── DATABASE SETUP ───────────────────────────────────────────────────────────
const dbPath = path.join(__dirname, 'db', 'hris.db');
if (!fs.existsSync(path.join(__dirname, 'db'))) fs.mkdirSync(path.join(__dirname, 'db'));

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Audit trail: who changed what, when, from where — append-only and tamper-evident (see lib/audit.js)
const audit = createAudit(db);
audit.init();

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'employee',
    employee_id INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    surname TEXT,
    given_name TEXT,
    middle_name TEXT,
    pos TEXT,
    dept TEXT,
    type TEXT DEFAULT 'Regular',
    start TEXT,
    bank TEXT,
    email TEXT,
    mobile TEXT,
    emergency TEXT,
    address TEXT,
    address_permanent TEXT,
    address_current TEXT,
    tin TEXT,
    sss_no TEXT,
    philhealth_no TEXT,
    pagibig_no TEXT,
    dob TEXT,
    civil_status TEXT,
    gender TEXT,
    smoker TEXT,
    religion TEXT,
    immediate_superior TEXT,
    end_of_contract TEXT,
    annual_evaluation TEXT,
    payslip_note TEXT,
    include_in_payroll INTEGER DEFAULT 1,
    shift_day_overrides TEXT,
    smb REAL DEFAULT 0,
    sss REAL DEFAULT 0,
    phic REAL DEFAULT 0,
    hdmf REAL DEFAULT 0,
    mpl REAL DEFAULT 0,
    dm REAL DEFAULT 0,
    load REAL DEFAULT 0,
    wht REAL DEFAULT 0,
    vl_bal REAL DEFAULT 15,
    sl_bal REAL DEFAULT 15,
    active INTEGER DEFAULT 1,
    sep_type TEXT,
    sep_date TEXT,
    sep_reason TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS onboarding_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    task TEXT NOT NULL,
    is_done INTEGER DEFAULT 0,
    done_at TEXT,
    done_by TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS offboarding_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    task TEXT NOT NULL,
    is_done INTEGER DEFAULT 0,
    done_at TEXT,
    done_by TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS job_applicants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    applicant_code TEXT,
    full_name TEXT,
    first_name TEXT,
    last_name TEXT,
    headline TEXT,
    address TEXT,
    mobile_number TEXT,
    email_address TEXT,
    position_applied TEXT,
    expected_salary REAL,
    education TEXT,
    experience TEXT,
    summary TEXT,
    cover_letter TEXT,
    screening_answers TEXT,
    resume_url TEXT,
    photo_url TEXT,
    status TEXT DEFAULT 'New Applicant',
    source TEXT DEFAULT 'Application Form (Web)',
    rejection_reason TEXT,
    offer_salary REAL,
    offer_start_date TEXT,
    employee_id INTEGER,
    employee_code TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS benefit_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    code TEXT,
    category TEXT,
    provider TEXT,
    description TEXT,
    ee_contribution_type TEXT DEFAULT 'none',
    ee_contribution_value REAL DEFAULT 0,
    er_contribution_type TEXT DEFAULT 'none',
    er_contribution_value REAL DEFAULT 0,
    frequency TEXT DEFAULT 'Monthly',
    eligibility_rule TEXT DEFAULT 'all',
    eligibility_param TEXT,
    effective_date TEXT,
    expiration_date TEXT,
    status TEXT DEFAULT 'Active',
    remarks TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    period TEXT NOT NULL,
    days REAL DEFAULT 0,
    ot REAL DEFAULT 0,
    ot_nd REAL DEFAULT 0,
    rest_day REAL DEFAULT 0,
    holiday REAL DEFAULT 0,
    leave_pay REAL DEFAULT 0,
    commission REAL DEFAULT 0,
    other_add REAL DEFAULT 0,
    other_ded REAL DEFAULT 0,
    late REAL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(employee_id, period),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS time_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    log_date TEXT NOT NULL,
    time_in TEXT,
    lunch_out TEXT,
    lunch_in TEXT,
    merienda_out TEXT,
    merienda_in TEXT,
    time_out TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS leave_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    type TEXT,
    from_date TEXT,
    to_date TEXT,
    days REAL DEFAULT 0,
    reason TEXT,
    status TEXT DEFAULT 'Pending',
    pay TEXT DEFAULT 'With Pay',
    half_day INTEGER DEFAULT 0,
    filed_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS perf_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    period TEXT,
    evaluator TEXT,
    job_score TEXT,
    att_score TEXT,
    team_score TEXT,
    init_score TEXT,
    overall TEXT,
    remarks TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS disc_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    incident_date TEXT,
    type TEXT,
    level TEXT,
    sanction TEXT,
    status TEXT DEFAULT 'Open',
    details TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS evr_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    filed_by_user_id INTEGER NOT NULL,
    incident_date TEXT NOT NULL,
    evr_form_filename TEXT NOT NULL,
    evr_form_original_name TEXT,
    supporting_doc_filename TEXT NOT NULL,
    supporting_doc_original_name TEXT,
    status TEXT DEFAULT 'Pending Review',
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS payslip_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    period TEXT NOT NULL,
    pdate TEXT,
    sent_at TEXT DEFAULT (datetime('now')),
    email_sent_to TEXT,
    basic_pay REAL,
    total_earnings REAL,
    total_deductions REAL,
    net_pay REAL,
    attendance_snapshot TEXT,
    employee_snapshot TEXT,
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS supervisor_subordinates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supervisor_user_id INTEGER NOT NULL,
    employee_id INTEGER NOT NULL,
    UNIQUE(supervisor_user_id, employee_id),
    FOREIGN KEY(supervisor_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS payslip_approvals (
    period TEXT PRIMARY KEY,
    approved_by INTEGER,
    approved_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(approved_by) REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    body TEXT,
    target_employee_id INTEGER,
    month INTEGER,
    year INTEGER,
    pinned INTEGER DEFAULT 0,
    created_by INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY(target_employee_id) REFERENCES employees(id) ON DELETE SET NULL,
    FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS announcement_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    announcement_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mimetype TEXT,
    size INTEGER,
    uploaded_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY(announcement_id) REFERENCES announcements(id) ON DELETE CASCADE
  );
`);

// Migrate: add separation columns to existing databases if missing
['sep_type','sep_date','sep_reason'].forEach(col => {
  try { db.exec(`ALTER TABLE employees ADD COLUMN ${col} TEXT`); } catch(_) {}
});

// Migrate: add visibility flag to announcements (hide from employee/supervisor views, admin still sees it)
try { db.exec(`ALTER TABLE announcements ADD COLUMN hidden_from_employees INTEGER DEFAULT 0`); } catch(_) {}

// Seed default shifts if none exist
const shiftCount = db.prepare('SELECT COUNT(*) as c FROM shifts').get();
if (shiftCount.c === 0) {
  const insShift = db.prepare('INSERT OR IGNORE INTO shifts (name, start_time, end_time) VALUES (?, ?, ?)');
  insShift.run('Morning Shift', '08:00', '17:00');
  insShift.run('Afternoon Shift', '14:00', '23:00');
  insShift.run('Night Shift', '22:00', '06:00');
}

// Seed default admin account if no users exist
const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get();
if (userCount.c === 0) {
  const hash = bcrypt.hashSync('admin123', 10);
  db.prepare("INSERT INTO users (username, password, role) VALUES (?, ?, 'admin')").run('admin', hash);
  console.log('✅ Default admin created: username=admin, password=admin123');
}


// ── ONE-TIME CHANGE OF LEAVE POLICY (days are now deducted on APPROVAL, not when a leave is filed) ─────────────────────────────────
// Leaves that are still PENDING were already charged when they were filed. Under the new rule a Pending leave holds nothing, so those
// days are given back ONCE — otherwise approving them would deduct a second time. A copy of the database is taken first, every change is
// listed in schema_migrations.details and in the Audit Log, and the marker row makes sure this never runs twice.
(function migrateLeaveDeductOnApproval() {
  const NAME = 'leave_deduct_on_approval_v1';
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT, details TEXT)");
  if (db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(NAME)) return;
  const col = (t) => (t && (t.includes('VL') || t.includes('Vacation'))) ? 'vl_bal' : ((t && (t.includes('SL') || t.includes('Sick'))) ? 'sl_bal' : null);
  const pending = db.prepare("SELECT * FROM leave_records WHERE status = 'Pending' AND pay = 'With Pay' ORDER BY id").all().filter(l => col(l.type) && (+l.days || 0) > 0);
  let safetyCopy = null;
  if (pending.length) {
    try {
      const dir = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const d = new Date(), z = (n) => String(n).padStart(2, '0');
      safetyCopy = path.join(dir, 'pre-leave-policy-change-' + d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds()) + '.db');
      db.exec("VACUUM INTO '" + safetyCopy.replace(/'/g, "''") + "'");
    } catch (e) { console.error('⚠️  Could not make the safety copy before the leave-policy change (' + e.message + ') — continuing.'); safetyCopy = null; }
  }
  const changes = [];
  db.transaction(() => {
    for (const l of pending) {
      const c = col(l.type);
      const before = (db.prepare('SELECT ' + c + ' AS b FROM employees WHERE id = ?').get(l.employee_id) || {}).b;
      if (before === undefined) continue;                                       // employee no longer exists
      db.prepare('UPDATE employees SET ' + c + ' = ROUND(COALESCE(' + c + ', 0) + ?, 2) WHERE id = ?').run(+l.days, l.employee_id);
      const after = (db.prepare('SELECT ' + c + ' AS b FROM employees WHERE id = ?').get(l.employee_id) || {}).b;
      changes.push({ leaveId: l.id, employeeId: l.employee_id, balance: c === 'vl_bal' ? 'VL' : 'SL', days: +l.days, before, after });
    }
    db.prepare('INSERT INTO schema_migrations (name, applied_at, details) VALUES (?,?,?)').run(NAME, new Date().toISOString(), JSON.stringify({ safetyCopy, returned: changes }));
  })();
  for (const c of changes) {
    audit.event({ category: 'leave', action: 'Leave balance changed', employeeId: c.employeeId,
      summary: c.balance + ' ' + c.before + ' → ' + c.after + ' (policy change: pending leave #' + c.leaveId + ' no longer holds days — returned ' + c.days + ' day' + (c.days == 1 ? '' : 's') + '; deducted again only if approved)',
      details: { balance: c.balance, before: c.before, after: c.after, days: c.days, leaveId: c.leaveId, why: 'leave policy change: deduct on approval' } });
  }
  if (changes.length) console.log('♻️  Leave policy change: gave back the days of ' + changes.length + ' pending leave(s) (deducted only when approved from now on).' + (safetyCopy ? ' Safety copy: ' + safetyCopy : ''));
})();

// Seed default settings
const settingCount = db.prepare('SELECT COUNT(*) as c FROM settings').get();
if (settingCount.c === 0) {
  const defaults = {
    co_name: 'HMB Management Consultant',
    co_tin: '126-757-146-000',
    co_addr1: '21 B1 L5 Sta. Ana St',
    co_addr2: 'Pacita 1B, San Pedro, Laguna',
    co_prep: 'KMD. GRASPARIL',
    co_appr: 'KKM. BUÑAG',
    ejs_svc: '',
    ejs_tpl: '',
    ejs_key: ''
  };
  const ins = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);
}

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
const sessionParser = session({
  secret: process.env.SESSION_SECRET || 'hmb-hris-secret-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 8 * 60 * 60 * 1000 } // 8 hours
});
app.use(sessionParser);
if (!process.env.SESSION_SECRET) console.warn('⚠️  SESSION_SECRET is not set — using the built-in default secret. Set SESSION_SECRET in the environment (see OPERATIONS.md).');
// Serve uploaded files — must come after sessionParser above, since
// requireAuth (used here) reads req.session.user, which only exists once
// session middleware has run.
// Only the contents of /public are meant to be downloadable. If a server file, a database, a backup or a config file ever lands in
// there by mistake (it has happened: a copy of server.js), refuse to serve it instead of handing out the code or the data.
const BLOCKED_PUBLIC = /(^|\/)(server\.js|package(-lock)?\.json|npm-shrinkwrap\.json|\.env[^/]*|\.git(ignore|attributes)?|\.npmrc|ecosystem\.config\.[cm]?js|[^/]*\.(db|db-wal|db-shm|sqlite3?|sql|bak|log|pem|key|crt|p12|pfx|gz|zip|tar|tgz|7z))$|(^|\/)(db|backups|node_modules|\.git)(\/|$)/i;
app.use((req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return next();
  let p; try { p = decodeURIComponent(req.path); } catch (e) { return res.status(400).send('Bad request'); }
  if (BLOCKED_PUBLIC.test(p)) return res.status(404).send('Not found');
  next();
});
app.use('/uploads', requireAuth, express.static(uploadsDir));
// HTML and JS are revalidated on every load (cheap: the browser still uses its copy when nothing changed), so a deploy is never
// hidden behind a stale cached page.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => { if (/\.(html?|js)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache'); }
}));

// ─── WEBSOCKET CONNECTION HANDLER ────────────────────────────────────────────
wss.on('connection', (ws, req) => {
  const user = req.session.user;
  // Fetch supervisor's subordinate employee IDs so we can filter broadcasts
  let supervisorSubIds = [];
  if (user.role === 'supervisor') {
    supervisorSubIds = db.prepare(
      'SELECT employee_id FROM supervisor_subordinates WHERE supervisor_user_id=?'
    ).all(user.id).map(r => r.employee_id);
  }
  clients.set(ws, {
    userId:           user.id,
    role:             user.role,
    employeeId:       user.employee_id || null,
    supervisorSubIds: supervisorSubIds
  });

  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));

  // Send a welcome/connected confirmation
  ws.send(JSON.stringify({ type: 'connected', message: 'WebSocket connected' }));
});

// ─── AUTH MIDDLEWARE ──────────────────────────────────────────────────────────
// Roles: admin (full access) · admin_readonly (sees everything an admin sees but can
// change nothing) · management · supervisor · employee · hr_intern.
//
// admin_readonly is enforced on the server in three layers, so it never depends on what
// the page chooses to show:
//   1. refreshAdminRole — re-reads the role from the database on every request, so when a
//      full admin changes someone's permission it takes effect immediately (no re-login).
//   2. readOnlyGuard    — rejects EVERY non-GET request from a read-only admin, on every
//      route (only logout and changing their own password are exempt).
//   3. the require* guards below also let a read-only admin through on GET requests only.
const ROLE_ADMIN = 'admin';
const ROLE_ADMIN_RO = 'admin_readonly';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RO_ALLOWED_WRITES = new Set(['/api/logout', '/api/change-password']);
const RO_MESSAGE = 'Read-only account — you can view this but not change it.';
// "Admin-level" for the purpose of what data a user may SEE (full admin or read-only admin).
function isAdminRole(role) { return role === ROLE_ADMIN || role === ROLE_ADMIN_RO; }
// May `role` pass a guard that names `allowed` roles? A read-only admin passes wherever a
// full admin would, but only for GET/HEAD/OPTIONS.
function roleAllowed(role, allowed, method) {
  if (allowed.includes(role)) return true;
  return role === ROLE_ADMIN_RO && allowed.includes(ROLE_ADMIN) && SAFE_METHODS.has(method);
}
function denyFor(u, fallback) {
  return { success: false, error: u && u.role === ROLE_ADMIN_RO ? RO_MESSAGE : fallback };
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Not authenticated' });
  next();
}
function requireAdmin(req, res, next) {
  const u = req.session.user;
  if (!u || !roleAllowed(u.role, ['admin'], req.method)) return res.status(403).json(denyFor(u, 'Admin only'));
  next();
}
function requireAdminOrManagement(req, res, next) {
  const u = req.session.user;
  if (!u || !roleAllowed(u.role, ['admin', 'management'], req.method)) return res.status(403).json(denyFor(u, 'Not authorized'));
  next();
}
function requireAdminOrSupervisor(req, res, next) {
  const u = req.session.user;
  if (!u || !roleAllowed(u.role, ['admin', 'supervisor'], req.method)) return res.status(403).json(denyFor(u, 'Not authorized'));
  next();
}
// HR Intern accounts are otherwise view-only, but are specifically allowed
// to edit Employee Time Logs (per explicit request) — used only on the
// timelog edit/file-punch routes below, nowhere else. (A read-only admin is
// deliberately NOT allowed here: these routes are all writes.)
function requireAdminOrHrIntern(req, res, next) {
  const u = req.session.user;
  if (!u || !['admin', 'hr_intern'].includes(u.role)) return res.status(403).json(denyFor(u, 'Not authorized'));
  next();
}

// Layer 1: keep an admin session's role in step with the database.
function refreshAdminRole(req, res, next) {
  // Runs for EVERY signed-in person (admin, supervisor, employee, …), so a role change or a deleted account takes effect on the very next
  // request, not when their session expires hours later (a demoted supervisor must not keep approving leave).
  const u = req.session && req.session.user;
  if (u) {
    const row = db.prepare('SELECT role FROM users WHERE id = ?').get(u.id);
    if (!row) { // account was deleted while signed in
      return req.session.destroy(() => res.status(401).json({ error: 'Not authenticated' }));
    }
    if (row.role !== u.role) u.role = row.role; // role changed by a full admin
  }
  next();
}
// Layer 2: a read-only admin can never write, whatever the route.
function readOnlyGuard(req, res, next) {
  const u = req.session && req.session.user;
  if (u && u.role === ROLE_ADMIN_RO && !SAFE_METHODS.has(req.method)) {
    const p = req.originalUrl.split('?')[0].replace(/\/+$/, '');
    if (!RO_ALLOWED_WRITES.has(p)) return res.status(403).json({ success: false, error: RO_MESSAGE });
  }
  next();
}
app.use('/api', refreshAdminRole);
app.use('/api', audit.middleware());      // before the read-only guard, so refused attempts are recorded too
app.use('/api', readOnlyGuard);

// ─── OPERATIONS: version, health, audit viewer, backups ───────────────────────────────────────
const publicDir = path.join(__dirname, 'public');
const STARTED_AT = new Date().toISOString();
const APP_VERSION = (() => {
  if (process.env.APP_VERSION) return String(process.env.APP_VERSION).slice(0, 40);
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: __dirname, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || 'dev'; } catch (e) { /* not a git checkout */ }
  try { return 'v' + require('./package.json').version; } catch (e) { /* no package.json */ }
  return 'dev';
})();
// A stamp that changes whenever a page or script in /public changes — so open browser tabs notice a deploy even when only an HTML file
// was replaced (no server restart, so the version above does not change).
let _stamp = { t: 0, v: '' };
function assetStamp() {
  const now = Date.now();
  if (now - _stamp.t < (Number(process.env.HRIS_ASSET_STAMP_TTL_MS) || 15000)) return _stamp.v;
  let max = 0;
  try { for (const f of fs.readdirSync(publicDir)) if (/\.(html?|js|json)$/i.test(f)) max = Math.max(max, fs.statSync(path.join(publicDir, f)).mtimeMs); } catch (e) { /* ignore */ }
  _stamp = { t: now, v: String(Math.round(max)) };
  return _stamp.v;
}
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ version: APP_VERSION, assets: assetStamp(), startedAt: STARTED_AT });
});
// Minimal, public, for uptime monitors (UptimeRobot, scripts/healthcheck.sh): reveals nothing beyond "up" and the version.
app.get('/healthz', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { db.prepare('SELECT 1').get(); res.json({ ok: true, version: APP_VERSION, uptimeSec: Math.round(process.uptime()) }); }
  catch (e) { res.status(503).json({ ok: false, error: 'database unavailable' }); }
});

function requireFullAdmin(req, res, next) {
  const u = req.session.user;
  if (!u || u.role !== ROLE_ADMIN) return res.status(403).json(denyFor(u, 'Admin only'));
  next();
}
function fmtBytes(n) { if (n == null) return '?'; const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return (i ? n.toFixed(1) : n) + ' ' + u[i]; }
async function alertAdmins(text) {
  const url = process.env.ALERT_WEBHOOK_URL;      // a Teams / Slack incoming-webhook URL: any endpoint that accepts {"text": "..."}
  if (!url) return;
  try { await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000) }); }
  catch (e) { console.error('[alert] could not reach the alert webhook:', e.message); }
}
let _defPw = { t: 0, v: null };
function defaultAdminPasswordInUse() {
  const now = Date.now();
  if (_defPw.v !== null && now - _defPw.t < 300000) return _defPw.v;
  let v = false;
  try { const u = db.prepare("SELECT password FROM users WHERE username = 'admin'").get(); v = !!(u && bcrypt.compareSync('admin123', u.password)); } catch (e) { /* ignore */ }
  _defPw = { t: now, v };
  return v;
}

// ── Audit log (admins; a read-only admin may read) ──
app.get('/api/audit', requireAdmin, (req, res) => {
  const out = audit.query(req.query || {});
  out.facets = audit.facets();
  res.json(out);
});
app.get('/api/audit/export.csv', requireAdmin, (req, res) => {
  audit.event({ category: 'system', action: 'Audit log exported', summary: 'CSV download' });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="hmb-audit-log-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.send('\ufeff' + audit.csv(req.query || {}));
});
app.get('/api/audit/verify', requireAdmin, (req, res) => {
  const anchors = backupLib.listBackups(BACKUP_DIR).map(b => b.auditHead).filter(Boolean);
  res.json(audit.verify(anchors));
});

// ── Backups ──
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
const BACKUP_HOUR = Number.isFinite(parseInt(process.env.BACKUP_HOUR)) ? parseInt(process.env.BACKUP_HOUR) : 2;
let backupRunning = false, lastBackupError = null;
async function runBackup(reason) {
  if (backupRunning) throw new Error('A backup is already running.');
  backupRunning = true;
  try {
    const m = await backupLib.createBackup({ db, dir: BACKUP_DIR, reason, version: APP_VERSION });
    const removed = backupLib.pruneBackups(BACKUP_DIR);
    lastBackupError = null;
    audit.event({ category: 'system', action: 'Database backup created', summary: m.name + ' (' + fmtBytes(m.sizeBytes) + ')' + (removed.length ? '; ' + removed.length + ' old backup(s) removed' : ''),
                  details: { reason, integrity: m.integrity, tables: m.tables, removed } });
    return m;
  } catch (e) {
    lastBackupError = { at: new Date().toISOString(), message: e.message };
    audit.event({ category: 'system', action: 'Database backup FAILED', result: 'error', summary: e.message });
    alertAdmins('⚠️ HMB HRIS: the database backup FAILED — ' + e.message);
    throw e;
  } finally { backupRunning = false; }
}
app.get('/api/backups', requireAdmin, (req, res) => {
  const list = backupLib.listBackups(BACKUP_DIR);
  const last = list[0] || null;
  res.json({
    dir: BACKUP_DIR, hour: BACKUP_HOUR, running: backupRunning, lastError: lastBackupError,
    policy: { recent: 14, weeks: 8, months: 6 },
    nextScheduled: process.env.HRIS_DISABLE_BACKUPS ? null : backupLib.nextScheduled({ lastBackupAt: last && last.createdAt, hour: BACKUP_HOUR }).toISOString(),
    diskFreeBytes: backupLib.diskFreeBytes(fs.existsSync(BACKUP_DIR) ? BACKUP_DIR : __dirname),
    canManage: req.session.user.role === ROLE_ADMIN, webhookConfigured: !!process.env.ALERT_WEBHOOK_URL,
    backups: list.map(b => ({ name: b.name, createdAt: b.createdAt, reason: b.reason, sizeBytes: b.sizeBytes, integrity: b.integrity, version: b.version || '', tables: b.tables || {}, auditHead: b.auditHead || null }))
  });
});
app.post('/api/backups', requireAdmin, requireFullAdmin, async (req, res) => {
  try {
    const m = await runBackup('manual');
    audit.note({ summary: m.name + ' (' + fmtBytes(m.sizeBytes) + ')' });
    res.json({ success: true, backup: m });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.get('/api/backups/:name/download', requireAdmin, requireFullAdmin, (req, res) => {
  const name = req.params.name;
  if (!backupLib.NAME_RE.test(name)) return res.status(400).json({ success: false, error: 'Invalid backup name.' });
  const full = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(full)) return res.status(404).json({ success: false, error: 'Backup not found.' });
  audit.event({ category: 'system', action: 'Database backup downloaded', summary: name });
  res.download(full, name);
});
// ── Health detail for the admin screen ──
app.get('/api/health', requireAdmin, (req, res) => {
  const list = backupLib.listBackups(BACKUP_DIR);
  let dbBytes = null, walBytes = null;
  try { dbBytes = fs.statSync(dbPath).size; } catch (e) { /* ignore */ }
  try { walBytes = fs.statSync(dbPath + '-wal').size; } catch (e) { /* no WAL right now */ }
  res.json({
    version: APP_VERSION, startedAt: STARTED_AT, uptimeSec: Math.round(process.uptime()), node: process.version, memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    dbBytes, walBytes, audit: { rows: audit.count(), head: audit.head() },
    backups: { count: list.length, last: list[0] ? { name: list[0].name, createdAt: list[0].createdAt, integrity: list[0].integrity } : null, lastError: lastBackupError, diskFreeBytes: backupLib.diskFreeBytes(fs.existsSync(BACKUP_DIR) ? BACKUP_DIR : __dirname) },
    security: { defaultAdminPassword: defaultAdminPasswordInUse(), sessionSecretFromEnv: !!process.env.SESSION_SECRET, alertWebhook: !!process.env.ALERT_WEBHOOK_URL }
  });
});
// Nightly backup: after BACKUP_HOUR each day, catching up once if a run was missed. (Tests switch this off with HRIS_DISABLE_BACKUPS=1.)
if (!process.env.HRIS_DISABLE_BACKUPS) {
  const tick = () => {
    const last = backupLib.listBackups(BACKUP_DIR)[0];
    if (backupLib.shouldRunScheduled({ lastBackupAt: last && last.createdAt, hour: BACKUP_HOUR })) runBackup('scheduled').catch(e => console.error('[backup] scheduled backup failed:', e.message));
  };
  setTimeout(tick, Number(process.env.HRIS_FIRST_BACKUP_DELAY_MS) || 20000).unref();
  setInterval(tick, 30 * 60 * 1000).unref();
}

// ─── AUTH ROUTES ──────────────────────────────────────────────────────────────
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !bcrypt.compareSync(password, user.password)) {
    audit.event({ category: 'accounts', action: 'Sign-in failed', result: 'failed', actor: { id: user ? user.id : null, name: String(username || '?').slice(0, 60), role: user ? user.role : null },
                  summary: 'Failed sign-in for "' + String(username || '').slice(0, 60) + '"' + (user ? '' : ' (no such account)') });
    return res.json({ success: false, error: 'Invalid username or password' });
  }
  req.session.user = { id: user.id, username: user.username, role: user.role, employee_id: user.employee_id };
  audit.event({ category: 'accounts', action: 'Signed in', actor: { id: user.id, name: user.username, role: user.role }, summary: user.username + ' signed in' });
  res.json({ success: true, role: user.role, username: user.username });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.post('/api/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.json({ success: false, error: 'Missing required fields.' });
  if (newPassword.length < 8) return res.json({ success: false, error: 'New password must be at least 8 characters.' });
  const userId = req.session.user.id;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return res.json({ success: false, error: 'User not found.' });
  if (!bcrypt.compareSync(currentPassword, user.password)) return res.json({ success: false, error: 'Current password is incorrect.' });
  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, userId);
  _defPw = { t: 0, v: null };   // re-check whether the default admin password is still in use
  audit.note({ summary: 'Own password changed' });
  res.json({ success: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  const u = req.session.user;
  // Augment with location policy fields from the linked employee record
  if (u.employee_id) {
    const emp = db.prepare('SELECT loc_policy, loc_lat, loc_lng, loc_radius, loc_wfh_days FROM employees WHERE id=?').get(u.employee_id);
    if (emp) {
      return res.json({
        ...u,
        loc_policy:    emp.loc_policy    || 'office',
        loc_lat:       emp.loc_lat       || null,
        loc_lng:       emp.loc_lng       || null,
        loc_radius:    emp.loc_radius    || 300,
        loc_wfh_days:  emp.loc_wfh_days  || null  // e.g. "1,3" = Mon+Wed; null = any day
      });
    }
  }
  res.json(u);
});

// ─── USER MANAGEMENT (Admin) ──────────────────────────────────────────────────
app.get('/api/users', requireAdminOrManagement, (req, res) => {
  const users = db.prepare('SELECT id, username, role, employee_id, created_at FROM users').all();
  res.json(users);
});

const KNOWN_ROLES = ['admin', 'admin_readonly', 'management', 'supervisor', 'employee', 'hr_intern'];
app.post('/api/users', requireAdmin, (req, res) => {
  const { username, password, role, employee_id } = req.body;
  if (!username || !password) return res.json({ success: false, error: 'Username and password required' });
  if (role && !KNOWN_ROLES.includes(role)) return res.json({ success: false, error: 'Unknown role.' });
  const hash = bcrypt.hashSync(password, 10);
  try {
    db.prepare('INSERT INTO users (username, password, role, employee_id) VALUES (?, ?, ?, ?)').run(username, hash, role || 'employee', employee_id || null);
    audit.note({ summary: 'Created account "' + username + '" (' + (role || 'employee') + ')' });
    // HR Intern accounts are never part of payroll — enforced here rather
    // than relying on someone remembering to toggle the "Include in
    // Payroll" checkbox by hand whenever one of these accounts is created.
    if (role === 'hr_intern' && employee_id) {
      db.prepare('UPDATE employees SET include_in_payroll=0 WHERE id=?').run(employee_id);
    }
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, error: 'Username already exists' });
  }
});

app.put('/api/users/:id/password', requireAdmin, (req, res) => {
  const { password } = req.body;
  const hash = bcrypt.hashSync(password, 10);
  const pwUser = db.prepare('SELECT username FROM users WHERE id = ?').get(req.params.id);
  audit.note({ summary: 'Password reset for "' + (pwUser ? pwUser.username : '#' + req.params.id) + '"' });
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, req.params.id);
  _defPw = { t: 0, v: null };   // re-check whether the default admin password is still in use
  res.json({ success: true });
});

app.delete('/api/users/:id', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT id, role, username FROM users WHERE id = ?').get(req.params.id);
  if (target) audit.note({ summary: 'Deleted account "' + target.username + '" (' + target.role + ')' });
  if (target && target.id === req.session.user.id) {
    return res.json({ success: false, error: 'You cannot delete your own account.' });
  }
  if (target && target.role === ROLE_ADMIN) {
    const fullAdmins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    if (fullAdmins <= 1) return res.json({ success: false, error: 'This is the only admin who can edit — it cannot be deleted.' });
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// Set another admin account to read-only, or give it editing rights back.
// Only a full admin can reach this (requireAdmin turns a read-only admin away), and a
// full admin cannot change their own account or remove the last admin who can edit.
const TEAM_ROLES = ['employee', 'supervisor'];
// What turning a supervisor into an employee leaves behind. Their team list is KEPT (it comes back if they are made a supervisor again),
// but staff whose only supervisor was this person lose their approver, and their pending leaves then need an admin.
function roleImpact(userId) {
  const staffAssigned = db.prepare('SELECT COUNT(*) AS n FROM supervisor_subordinates WHERE supervisor_user_id = ?').get(userId).n;
  const orphans = db.prepare(`SELECT s.employee_id AS id FROM supervisor_subordinates s WHERE s.supervisor_user_id = ? AND NOT EXISTS (
      SELECT 1 FROM supervisor_subordinates s2 JOIN users u2 ON u2.id = s2.supervisor_user_id
      WHERE s2.employee_id = s.employee_id AND s2.supervisor_user_id <> s.supervisor_user_id AND u2.role = 'supervisor')`).all(userId).map(r => r.id);
  let pendingLeaves = 0;
  if (orphans.length) pendingLeaves = db.prepare(`SELECT COUNT(*) AS n FROM leave_records WHERE status = 'Pending' AND employee_id IN (${orphans.map(() => '?').join(',')})`).get(...orphans).n;
  return { staffAssigned, unsupervisedStaff: orphans.length, pendingLeaves };
}
app.get('/api/users/:id/role-impact', requireAdmin, (req, res) => {
  const t = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ success: false, error: 'User not found.' });
  res.json({ role: t.role, ...roleImpact(t.id) });
});
app.put('/api/users/:id/role', requireAdmin, (req, res) => {
  const newRole = req.body && req.body.role;
  const target = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.json({ success: false, error: 'User not found.' });
  const adminSide = isAdminRole(target.role), teamSide = TEAM_ROLES.includes(target.role);
  if (!adminSide && !teamSide) return res.json({ success: false, error: 'Only admin, supervisor and employee accounts can be switched here.' });
  if (adminSide && ![ROLE_ADMIN, ROLE_ADMIN_RO].includes(newRole)) return res.json({ success: false, error: 'Role must be admin or admin_readonly.' });
  if (teamSide && !TEAM_ROLES.includes(newRole)) return res.json({ success: false, error: 'This account can only be switched between employee and supervisor.' });
  if (target.id === req.session.user.id) return res.json({ success: false, error: 'You cannot change your own permission.' });
  if (target.role === newRole) return res.json({ success: true, role: newRole, unchanged: true });
  if (adminSide && newRole === ROLE_ADMIN_RO) {
    const fullAdmins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    if (fullAdmins <= 1) return res.json({ success: false, error: 'At least one admin must keep editing rights.' });
  }
  const impact = (teamSide && target.role === 'supervisor') ? roleImpact(target.id) : null;
  audit.note({ summary: '"' + target.username + '": ' + target.role + ' → ' + newRole + (impact && impact.staffAssigned ? ' (' + impact.staffAssigned + ' staff assigned, ' + impact.unsupervisedStaff + ' left with no supervisor, ' + impact.pendingLeaves + ' pending leave(s) now need an admin)' : ''),
               details: Object.assign({ user: target.username, from: target.role, to: newRole }, impact || {}) });
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(newRole, target.id);
  res.json(Object.assign({ success: true, role: newRole }, impact || {}));
});

// ─── SUPERVISOR: SUBORDINATE MANAGEMENT (Admin assigns) ───────────────────────
// Get all subordinates for a supervisor user
app.get('/api/supervisor/:userId/subordinates', requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT ss.id, ss.employee_id, e.name, e.pos, e.dept
    FROM supervisor_subordinates ss
    JOIN employees e ON ss.employee_id = e.id
    WHERE ss.supervisor_user_id = ? AND e.active = 1
    ORDER BY e.name
  `).all(req.params.userId);
  res.json(rows);
});

// Add a subordinate to a supervisor
app.post('/api/supervisor/:userId/subordinates', requireAdmin, (req, res) => {
  const { employee_id } = req.body;
  try {
    db.prepare('INSERT INTO supervisor_subordinates (supervisor_user_id, employee_id) VALUES (?,?)').run(req.params.userId, employee_id);
    res.json({ success: true });
  } catch(e) {
    res.json({ success: false, error: 'Already assigned' });
  }
});

// Remove a subordinate from a supervisor
app.delete('/api/supervisor/:userId/subordinates/:empId', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM supervisor_subordinates WHERE supervisor_user_id=? AND employee_id=?').run(req.params.userId, req.params.empId);
  res.json({ success: true });
});

// ─── SUPERVISOR: GET THEIR OWN SUBORDINATE LIST ────────────────────────────────
app.get('/api/my/subordinates', requireAdminOrSupervisor, (req, res) => {
  if (isAdminRole(req.session.user.role)) {
    // Admin sees all employees
    const emps = db.prepare('SELECT * FROM employees WHERE active=1 ORDER BY name').all();
    return res.json(emps.map(mapEmployee));
  }
  const rows = db.prepare(`
    SELECT e.* FROM supervisor_subordinates ss
    JOIN employees e ON ss.employee_id = e.id
    WHERE ss.supervisor_user_id = ? AND e.active = 1
    ORDER BY e.name
  `).all(req.session.user.id);
  res.json(rows.map(mapEmployee));
});

// ─── SUPERVISOR: GET LEAVES OF SUBORDINATES ────────────────────────────────────
app.get('/api/my/leaves', requireAdminOrSupervisor, (req, res) => {
  let empIds;
  if (isAdminRole(req.session.user.role)) {
    empIds = db.prepare('SELECT id FROM employees WHERE active=1').all().map(e => e.id);
  } else {
    empIds = db.prepare('SELECT employee_id FROM supervisor_subordinates WHERE supervisor_user_id=?').all(req.session.user.id).map(r => r.employee_id);
  }
  if (!empIds.length) return res.json([]);
  const placeholders = empIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT l.*, e.name as emp_name, e.pos as emp_pos, e.dept as emp_dept, e.vl_bal as emp_vl, e.sl_bal as emp_sl
    FROM leave_records l JOIN employees e ON l.employee_id=e.id
    WHERE l.employee_id IN (${placeholders})
    ORDER BY l.filed_at DESC
  `).all(...empIds);
  // For a Pending, paid VL/SL leave the approver is told which balance it would draw on and how much is available, because
  // approving is the moment the days come off. Nothing about balances is sent for leaves that are already decided or that use no balance.
  const kindOf = (t) => (t && (t.includes('VL') || t.includes('Vacation'))) ? 'VL' : ((t && (t.includes('SL') || t.includes('Sick'))) ? 'SL' : null);
  res.json(rows.map(r => {
    const kind = kindOf(r.type), decides = r.status === 'Pending' && r.pay === 'With Pay' && kind;
    return {
      id: r.id, empId: r.employee_id, empName: r.emp_name, empPos: r.emp_pos, empDept: r.emp_dept,
      type: r.type, from: r.from_date, to: r.to_date, days: r.days,
      reason: r.reason, status: r.status, pay: r.pay, halfDay: !!r.half_day, filedAt: r.filed_at,
      balKind: decides ? kind : null, availBal: decides ? Math.round(((kind === 'VL' ? r.emp_vl : r.emp_sl) || 0) * 100) / 100 : null
    };
  }));
});

// ─── SUPERVISOR: APPROVE / DENY LEAVE ─────────────────────────────────────────
app.put('/api/my/leaves/:id', requireAdminOrSupervisor, (req, res) => {
  const { status, remarks } = req.body;
  if (!['Approved','Denied'].includes(status)) return res.json({ success: false, error: 'Invalid status' });

  // Verify this leave belongs to one of their subordinates (skip for admin)
  const rec = db.prepare('SELECT * FROM leave_records WHERE id=?').get(req.params.id);
  if (!rec) return res.json({ success: false, error: 'Leave record not found' });

  if (req.session.user.role !== 'admin') {
    const isSub = db.prepare('SELECT id FROM supervisor_subordinates WHERE supervisor_user_id=? AND employee_id=?').get(req.session.user.id, rec.employee_id);
    if (!isSub) return res.status(403).json({ success: false, error: 'Not your subordinate' });
  }

  const holdsBefore = rec.pay === 'With Pay' && leaveHoldsBalance(rec.status);
  db.prepare('UPDATE leave_records SET status=? WHERE id=?').run(status, req.params.id);

  // Days come off the balance only when a leave is APPROVED (a Pending or Denied leave holds nothing). The balance moves only when
  // the leave changes between holding and not holding — the same rule PUT /api/leave/:id (the admin Leave Tracker) uses.
  const holdsAfter = rec.pay === 'With Pay' && leaveHoldsBalance(status);
  audit.note({ employeeId: rec.employee_id, summary: 'Leave #' + rec.id + ' (' + rec.type + ', ' + rec.days + ' day' + (rec.days == 1 ? '' : 's') + '): ' + rec.status + ' → ' + status, details: { leaveId: rec.id, from: rec.status, to: status } });
  if (holdsBefore && !holdsAfter) adjustEmployeeLeaveBalance(rec.employee_id, rec.type, rec.days, 1, 'leave ' + status.toLowerCase() + ' by supervisor — days returned');
  else if (!holdsBefore && holdsAfter) adjustEmployeeLeaveBalance(rec.employee_id, rec.type, rec.days, -1, 'leave ' + status.toLowerCase() + ' by supervisor — days deducted');
  res.json({ success: true });
});

// ─── EMPLOYEES ────────────────────────────────────────────────────────────────
// ─── CAREERS PAGE (public job applications) ─────────────────────────────────
// Replaces the old direct-to-Supabase flow. The public form now uploads
// files and posts data here instead; this server uploads resumes/photos to
// Google Drive and stores everything else in this SQLite database.
function genApplicantCode() {
  const yr = new Date().getFullYear();
  const seq = String(Math.floor(Math.random() * 9000) + 1000);
  return `APP-${yr}-${seq}`;
}
function mapApplicant(r) {
  return {
    id: r.id, applicant_code: r.applicant_code, full_name: r.full_name,
    first_name: r.first_name, last_name: r.last_name, headline: r.headline,
    address: r.address, mobile_number: r.mobile_number, email_address: r.email_address,
    position_applied: r.position_applied, expected_salary: r.expected_salary,
    education: JSON.parse(r.education || '[]'), experience: JSON.parse(r.experience || '[]'),
    summary: r.summary, cover_letter: r.cover_letter,
    screening_answers: JSON.parse(r.screening_answers || '{}'),
    resume_url: r.resume_url, photo_url: r.photo_url,
    status: r.status, source: r.source, rejection_reason: r.rejection_reason,
    offer_salary: r.offer_salary, offer_start_date: r.offer_start_date,
    employee_id: r.employee_id, employee_code: r.employee_code, created_at: r.created_at
  };
}
app.options('/api/careers/apply', careersCors, (req, res) => res.sendStatus(204));
app.post('/api/careers/apply', careersCors, careersUpload.fields([
  { name: 'resume', maxCount: 1 },
  { name: 'photo', maxCount: 1 }
]), async (req, res) => {
  try {
    const b = req.body;
    let resumeUrl = null, photoUrl = null;
    const resumeFile = req.files && req.files.resume && req.files.resume[0];
    const photoFile = req.files && req.files.photo && req.files.photo[0];
    if (resumeFile) {
      const fname = `${Date.now()}_${resumeFile.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_')}`;
      resumeUrl = await uploadBufferToDrive(resumeFile.buffer, fname, resumeFile.mimetype);
    }
    if (photoFile) {
      const fname = `${Date.now()}_${photoFile.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_')}`;
      photoUrl = await uploadBufferToDrive(photoFile.buffer, fname, photoFile.mimetype);
    }
    const code = genApplicantCode();
    const fullName = `${b.first_name || ''} ${b.last_name || ''}`.trim();
    const r = db.prepare(`INSERT INTO job_applicants
      (applicant_code, full_name, first_name, last_name, headline, address, mobile_number, email_address,
       position_applied, expected_salary, education, experience, summary, cover_letter, screening_answers,
       resume_url, photo_url, status, source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      code, fullName, b.first_name || '', b.last_name || '', b.headline || '', b.address || '',
      b.mobile_number || '', b.email_address || '', b.position_applied || '', parseFloat(b.expected_salary) || 0,
      b.education || '[]', b.experience || '[]', b.summary || '', b.cover_letter || '', b.screening_answers || '{}',
      resumeUrl, photoUrl, 'New Applicant', 'Application Form (Web)'
    );
    const row = db.prepare('SELECT * FROM job_applicants WHERE id=?').get(r.lastInsertRowid);
    res.json(mapApplicant(row));
  } catch (e) {
    console.error('Careers application error:', e);
    res.status(500).json({ error: e.message || 'Could not process application.' });
  }
});
app.get('/api/careers/applicants', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM job_applicants ORDER BY created_at DESC LIMIT 1000').all();
  res.json(rows.map(mapApplicant));
});
app.patch('/api/careers/applicants/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT * FROM job_applicants WHERE id=?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const b = req.body;
  const merged = { ...mapApplicant(existing), ...b };
  db.prepare(`UPDATE job_applicants SET status=?, rejection_reason=?, offer_salary=?, offer_start_date=?,
    employee_id=?, employee_code=? WHERE id=?`).run(
    merged.status, merged.rejection_reason, merged.offer_salary, merged.offer_start_date,
    merged.employee_id, merged.employee_code, req.params.id
  );
  res.json({ success: true });
});
app.delete('/api/careers/applicants/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM job_applicants WHERE id=?').run(req.params.id);
  res.json({ success: true });
});

// ─── ONBOARDING / OFFBOARDING CHECKLISTS ─────────────────────────────────────
const ONBOARDING_DEFAULT_TASKS = [
  'Employment contract signed',
  '201 file documents collected (TIN, SSS, PhilHealth, Pag-IBIG)',
  'Company email / HRIS account created',
  'Equipment issued (laptop, etc.)',
  'Payroll bank account confirmed',
  'Company policies & orientation briefing completed',
  'Introduced to supervisor and team',
  'Workstation and system access set up'
];
const OFFBOARDING_DEFAULT_TASKS = [
  'Resignation / termination letter on file',
  'Equipment returned (laptop, ID, access cards)',
  'Final pay and clearance computed',
  'HRIS account access revoked',
  'Exit interview conducted',
  'Certificate of Employment (COE) issued',
  'Handover of responsibilities completed',
  'Final government forms filed (BIR 2316, etc.)'
];
function mapChecklistItem(r) {
  return { id: r.id, empId: r.employee_id, task: r.task, isDone: !!r.is_done, doneAt: r.done_at, doneBy: r.done_by, sortOrder: r.sort_order };
}
function checklistRoutes(kind, table, defaults) {
  app.post(`/api/${kind}/start`, requireAdminOrHrIntern, (req, res) => {
    const empId = req.body.employeeId;
    if (!empId) return res.json({ success: false, error: 'employeeId required' });
    const existing = db.prepare(`SELECT COUNT(*) as c FROM ${table} WHERE employee_id=?`).get(empId);
    if (existing.c > 0) return res.json({ success: true, alreadyStarted: true });
    const insert = db.prepare(`INSERT INTO ${table} (employee_id, task, sort_order) VALUES (?,?,?)`);
    defaults.forEach((task, i) => insert.run(empId, task, i));
    res.json({ success: true });
  });
  app.get(`/api/${kind}`, requireAdminOrHrIntern, (req, res) => {
    const rows = db.prepare(`
      SELECT c.*, e.name as emp_name FROM ${table} c JOIN employees e ON c.employee_id=e.id
      ORDER BY e.name, c.sort_order
    `).all();
    const byEmp = {};
    rows.forEach(r => {
      if (!byEmp[r.employee_id]) byEmp[r.employee_id] = { empId: r.employee_id, empName: r.emp_name, items: [] };
      byEmp[r.employee_id].items.push(mapChecklistItem(r));
    });
    res.json(Object.values(byEmp));
  });
  app.patch(`/api/${kind}/:id`, requireAdminOrHrIntern, (req, res) => {
    const isDone = req.body.isDone ? 1 : 0;
    const doneAt = isDone ? new Date().toISOString() : null;
    const doneBy = isDone ? (req.session.user.username || '') : null;
    db.prepare(`UPDATE ${table} SET is_done=?, done_at=?, done_by=? WHERE id=?`).run(isDone, doneAt, doneBy, req.params.id);
    res.json({ success: true });
  });
  app.delete(`/api/${kind}/employee/:employeeId`, requireAdmin, (req, res) => {
    db.prepare(`DELETE FROM ${table} WHERE employee_id=?`).run(req.params.employeeId);
    res.json({ success: true });
  });
}
checklistRoutes('onboarding', 'onboarding_items', ONBOARDING_DEFAULT_TASKS);
checklistRoutes('offboarding', 'offboarding_items', OFFBOARDING_DEFAULT_TASKS);

app.get('/api/employees', requireAuth, (req, res) => {
  const emps = db.prepare('SELECT * FROM employees WHERE active = 1 ORDER BY name').all();
  res.json(emps.map(mapEmployee));
});

// ==================== BENEFIT TYPES (Benefits Management, Section 1) ====================
function mapBenefitType(b){
  return {
    id: b.id, name: b.name, code: b.code || '', category: b.category || '', provider: b.provider || '',
    description: b.description || '',
    eeContributionType: b.ee_contribution_type || 'none', eeContributionValue: b.ee_contribution_value || 0,
    erContributionType: b.er_contribution_type || 'none', erContributionValue: b.er_contribution_value || 0,
    frequency: b.frequency || 'Monthly',
    eligibilityRule: b.eligibility_rule || 'all', eligibilityParam: b.eligibility_param || '',
    effectiveDate: b.effective_date || '', expirationDate: b.expiration_date || '',
    status: b.status || 'Active', remarks: b.remarks || '',
    createdAt: b.created_at, updatedAt: b.updated_at
  };
}
// Any authenticated user can read the catalog (Management/read-only access per
// the spec's permission model); only Admin can create/edit for now — HR Staff
// submit-for-approval comes with the Approvals section in a later increment.
app.get('/api/benefit-types', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM benefit_types ORDER BY name').all();
  res.json(rows.map(mapBenefitType));
});

app.post('/api/benefit-types', requireAdmin, (req, res) => {
  const b = req.body;
  if (!b.name) return res.status(400).json({ success: false, error: 'Benefit Name is required.' });
  const r = db.prepare(`INSERT INTO benefit_types
    (name,code,category,provider,description,ee_contribution_type,ee_contribution_value,er_contribution_type,er_contribution_value,frequency,eligibility_rule,eligibility_param,effective_date,expiration_date,status,remarks,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`).run(
    b.name, b.code||'', b.category||'', b.provider||'', b.description||'',
    b.eeContributionType||'none', +b.eeContributionValue||0, b.erContributionType||'none', +b.erContributionValue||0,
    b.frequency||'Monthly', b.eligibilityRule||'all', b.eligibilityParam||'',
    b.effectiveDate||'', b.expirationDate||'', b.status||'Active', b.remarks||''
  );
  res.json({ success: true, id: r.lastInsertRowid });
});
app.put('/api/benefit-types/:id', requireAdmin, (req, res) => {
  const b = req.body;
  const existing = db.prepare('SELECT id FROM benefit_types WHERE id=?').get(req.params.id);
  if (!existing) return res.status(404).json({ success: false, error: 'Benefit not found.' });
  db.prepare(`UPDATE benefit_types SET
    name=?,code=?,category=?,provider=?,description=?,ee_contribution_type=?,ee_contribution_value=?,er_contribution_type=?,er_contribution_value=?,
    frequency=?,eligibility_rule=?,eligibility_param=?,effective_date=?,expiration_date=?,status=?,remarks=?,updated_at=datetime('now')
    WHERE id=?`).run(
    b.name, b.code||'', b.category||'', b.provider||'', b.description||'',
    b.eeContributionType||'none', +b.eeContributionValue||0, b.erContributionType||'none', +b.erContributionValue||0,
    b.frequency||'Monthly', b.eligibilityRule||'all', b.eligibilityParam||'',
    b.effectiveDate||'', b.expirationDate||'', b.status||'Active', b.remarks||'',
    req.params.id
  );
  res.json({ success: true });
});
// No DELETE route on purpose — the spec requires preserving benefit history
// and using soft deactivation ("Do not permanently delete historical
// records"), so Inactive status is the only supported removal path.

app.post('/api/employees', requireAdmin, (req, res) => {
  const e = req.body;
  const r = db.prepare(`INSERT INTO employees (name,surname,given_name,middle_name,pos,dept,type,start,bank,email,mobile,emergency,address,address_permanent,address_current,tin,sss_no,philhealth_no,pagibig_no,dob,civil_status,gender,smoker,religion,immediate_superior,end_of_contract,annual_evaluation,payslip_note,shift_day_overrides,include_in_payroll,smb,sss,phic,hdmf,mpl,dm,load,wht,vl_bal,sl_bal)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    e.name,e.surname||'',e.givenName||'',e.middleName||'',e.pos||'',e.dept||'',e.type||'Regular',e.start||'',e.bank||'',e.email||'',e.mobile||'',e.emergency||'',e.address||'',
    e.addressPermanent||'',e.addressCurrent||'',e.tin||'',e.sssNo||'',e.philhealthNo||'',e.pagibigNo||'',e.dob||'',e.civilStatus||'',e.gender||'',e.smoker||'',e.religion||'',
    e.immediateSuperior||'',e.endOfContract||'',e.annualEvaluation||'',e.payslipNote||'',e.shiftDayOverrides||e.shift_day_overrides||'',(e.includeInPayroll===false||e.includeInPayroll===0)?0:1,
    +e.smb||0,+e.sss||0,+e.phic||0,+e.hdmf||0,+e.mpl||0,+e.dm||0,+e.load||0,+e.wht||0,e.vlBal??0,e.slBal??0
  );
  audit.note({ employeeId: r.lastInsertRowid, summary: 'Employee "' + e.name + '" created (' + (e.type || 'Regular') + ', semi-monthly pay ' + (+e.smb || 0) + ')' });
  const ebStart = Number(e.earlyBirdBal);
  if (Number.isFinite(ebStart) && ebStart > 0) db.prepare('UPDATE employees SET early_bird_bal=? WHERE id=?').run(Math.round(ebStart * 100) / 100, r.lastInsertRowid);
  res.json({ success: true, id: r.lastInsertRowid });
});

// Which employee fields are shown with their old and new VALUES, and which are only marked "changed" (personal identifiers).
const EMP_AUDIT_FIELDS = { name: 'name', pos: 'position', dept: 'department', type: 'employment type', include_in_payroll: 'include in payroll', start: 'start date', shift_id: 'shift',
  smb: 'semi-monthly pay', sss: 'SSS', phic: 'PhilHealth', hdmf: 'Pag-IBIG', mpl: 'MPL', dm: 'deminimis', load: 'load', wht: 'withholding tax',
  vl_bal: 'VL balance', sl_bal: 'SL balance', early_bird_bal: 'Early Bird credit', immediate_superior: 'immediate superior', end_of_contract: 'end of contract',
  loc_policy: 'location policy', email: 'email', mobile: 'mobile' };
const EMP_AUDIT_MASKED = { bank: 'bank account', tin: 'TIN', sss_no: 'SSS number', philhealth_no: 'PhilHealth number', pagibig_no: 'Pag-IBIG number', dob: 'birth date',
  address: 'address', address_permanent: 'permanent address', address_current: 'current address', emergency: 'emergency contact', civil_status: 'civil status', gender: 'gender', religion: 'religion' };
function auditEmployeeChange(before, after, how) {
  if (!before || !after) return;
  const changes = {}, parts = [];
  const same = (a, b) => (a == null || a === '') && (b == null || b === '') ? true : (typeof a === 'number' || typeof b === 'number') ? Math.abs((+a || 0) - (+b || 0)) < 0.0001 : String(a) === String(b);
  for (const [col, label] of Object.entries(EMP_AUDIT_FIELDS)) if (!same(before[col], after[col])) { changes[label] = [before[col] == null ? null : before[col], after[col] == null ? null : after[col]]; parts.push(label + ' ' + (before[col] == null || before[col] === '' ? '(blank)' : before[col]) + ' → ' + (after[col] == null || after[col] === '' ? '(blank)' : after[col])); }
  for (const [col, label] of Object.entries(EMP_AUDIT_MASKED)) if (!same(before[col], after[col])) { changes[label] = ['(changed)', '(changed)']; parts.push(label + ' changed'); }
  if (!parts.length) { audit.note({ summary: 'Saved with no changes' }); return; }
  const balance = ['VL balance', 'SL balance', 'Early Bird credit'].some(k => changes[k]);
  audit.event({ category: balance ? 'leave' : 'employee', action: balance ? 'Leave balance edited in employee record' : 'Employee profile changed', employeeId: after.id,
                summary: parts.slice(0, 8).join('; ') + (parts.length > 8 ? '; +' + (parts.length - 8) + ' more' : ''), details: { changes, how } });
}
app.put('/api/employees/:id', requireAdmin, (req, res) => {
  const e = req.body;
  const empBefore = db.prepare('SELECT * FROM employees WHERE id=?').get(req.params.id);
  const shiftId   = e.shiftId ? parseInt(e.shiftId) : null;
  const locPolicy = e.locPolicy || 'office';
  const locLat    = (e.locLat  !== undefined && e.locLat  !== '') ? parseFloat(e.locLat)  : null;
  const locLng    = (e.locLng  !== undefined && e.locLng  !== '') ? parseFloat(e.locLng)  : null;
  const locRadius = e.locRadius ? parseInt(e.locRadius) : 300;
  // locWfhDays: comma-separated day numbers "1,3" or null; only meaningful for wfh policy
  const locWfhDays = (locPolicy === 'wfh' && e.locWfhDays) ? e.locWfhDays : null;
  db.prepare(`UPDATE employees SET name=?,surname=?,given_name=?,middle_name=?,pos=?,dept=?,type=?,start=?,bank=?,email=?,mobile=?,emergency=?,address=?,
    address_permanent=?,address_current=?,tin=?,sss_no=?,philhealth_no=?,pagibig_no=?,dob=?,civil_status=?,gender=?,smoker=?,religion=?,
    immediate_superior=?,end_of_contract=?,annual_evaluation=?,payslip_note=?,shift_day_overrides=?,include_in_payroll=?,
    smb=?,sss=?,phic=?,hdmf=?,mpl=?,dm=?,load=?,wht=?,shift_id=?,
    loc_policy=?,loc_lat=?,loc_lng=?,loc_radius=?,loc_wfh_days=? WHERE id=?`).run(
    e.name,e.surname||'',e.givenName||'',e.middleName||'',e.pos||'',e.dept||'',e.type||'Regular',e.start||'',e.bank||'',e.email||'',e.mobile||'',e.emergency||'',e.address||'',
    e.addressPermanent||'',e.addressCurrent||'',e.tin||'',e.sssNo||'',e.philhealthNo||'',e.pagibigNo||'',e.dob||'',e.civilStatus||'',e.gender||'',e.smoker||'',e.religion||'',
    e.immediateSuperior||'',e.endOfContract||'',e.annualEvaluation||'',e.payslipNote||'',e.shiftDayOverrides||e.shift_day_overrides||'',(e.includeInPayroll===false||e.includeInPayroll===0)?0:1,
    +e.smb||0,+e.sss||0,+e.phic||0,+e.hdmf||0,+e.mpl||0,+e.dm||0,+e.load||0,+e.wht||0, shiftId,
    locPolicy, locLat, locLng, locRadius, locWfhDays, req.params.id
  );
  // Leave balances (vl_bal / sl_bal) are deliberately NOT part of this general save. Many screens send the whole
  // in-memory employee back here just to change a shift, a day override or active status — and the balance they
  // carried could be out of date (a leave filed or approved since the page loaded), which used to overwrite the
  // real balance. A balance is changed only when the admin types a new number in the Edit Employee form, which
  // sends it explicitly as balanceChange: { vlBal?, slBal? } — and only for the field(s) actually edited.
  const bc = e.balanceChange;
  if (bc && typeof bc === 'object') {
    const num = v => (v === undefined || v === null || v === '' || !Number.isFinite(+v)) ? null : Math.max(0, Math.round(+v * 100) / 100);
    const vl = num(bc.vlBal), sl = num(bc.slBal), eb = num(bc.earlyBirdBal);
    if (vl !== null) db.prepare('UPDATE employees SET vl_bal=? WHERE id=?').run(vl, req.params.id);
    if (sl !== null) db.prepare('UPDATE employees SET sl_bal=? WHERE id=?').run(sl, req.params.id);
    if (eb !== null) db.prepare('UPDATE employees SET early_bird_bal=? WHERE id=?').run(eb, req.params.id);
  }
  auditEmployeeChange(empBefore, db.prepare('SELECT * FROM employees WHERE id=?').get(req.params.id), bc && typeof bc === 'object' ? 'edit form (balance typed in)' : 'edit');
  res.json({ success: true });
});

// Narrow, location-policy-only update — used by HR Intern accounts, who are
// allowed to edit Location Policies specifically but should NOT gain access
// to the full employee-update route above (which also touches salary, TIN,
// bank account, and every other employee field). Admin can use this too;
// it's simply a smaller surface for the one thing HR Intern is allowed to
// change here.
app.put('/api/employees/:id/location-policy', requireAdminOrHrIntern, (req, res) => {
  const e = req.body;
  const locPolicy = e.locPolicy || 'office';
  const locLat    = (e.locLat  !== undefined && e.locLat  !== '') ? parseFloat(e.locLat)  : null;
  const locLng    = (e.locLng  !== undefined && e.locLng  !== '') ? parseFloat(e.locLng)  : null;
  const locRadius = e.locRadius ? parseInt(e.locRadius) : 300;
  const locWfhDays = (locPolicy === 'wfh' && e.locWfhDays) ? e.locWfhDays : null;
  db.prepare(`UPDATE employees SET loc_policy=?,loc_lat=?,loc_lng=?,loc_radius=?,loc_wfh_days=? WHERE id=?`)
    .run(locPolicy, locLat, locLng, locRadius, locWfhDays, req.params.id);
  res.json({ success: true });
});

app.delete('/api/employees/:id', requireAdmin, (req, res) => {
  audit.note({ summary: 'Employee removed from active lists (deactivated)' });
  db.prepare('UPDATE employees SET active = 0 WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// Deactivate with separation details
app.post('/api/employees/:id/deactivate', requireAdmin, (req, res) => {
  const { sepType, sepDate, sepReason } = req.body;
  audit.note({ summary: 'Deactivated: ' + (sepType || 'Resignation') + ', effective ' + sepDate, details: { sepType: sepType || 'Resignation', sepDate, sepReason: String(sepReason || '').slice(0, 120) } });
  if (!sepDate) return res.json({ success: false, error: 'Effective date is required.' });
  try {
    db.prepare(`UPDATE employees SET active=0, sep_type=?, sep_date=?, sep_reason=? WHERE id=?`)
      .run(sepType||'Resignation', sepDate, sepReason||'', req.params.id);
    res.json({ success: true });
  } catch(e) {
    // Columns may not exist yet — add them and retry
    try {
      db.exec(`ALTER TABLE employees ADD COLUMN sep_type TEXT`);
    } catch(_){}
    try {
      db.exec(`ALTER TABLE employees ADD COLUMN sep_date TEXT`);
    } catch(_){}
    try {
      db.exec(`ALTER TABLE employees ADD COLUMN sep_reason TEXT`);
    } catch(_){}
    db.prepare(`UPDATE employees SET active=0, sep_type=?, sep_date=?, sep_reason=? WHERE id=?`)
      .run(sepType||'Resignation', sepDate, sepReason||'', req.params.id);
    res.json({ success: true });
  }
});

function mapEmployee(e) {
  return {
    id: e.id, name: e.name, pos: e.pos, dept: e.dept, type: e.type,
    start: e.start, bank: e.bank, email: e.email, mobile: e.mobile,
    emergency: e.emergency, address: e.address, tin: e.tin,
    smb: e.smb, sss: e.sss, phic: e.phic, hdmf: e.hdmf, mpl: e.mpl,
    dm: e.dm, load: e.load, wht: e.wht, vlBal: e.vl_bal, slBal: e.sl_bal, earlyBirdBal: e.early_bird_bal || 0, active: e.active,
    shiftId: e.shift_id || null,
    locPolicy:  e.loc_policy  || 'office',
    locLat:     e.loc_lat     || null,
    locLng:     e.loc_lng     || null,
    locRadius:  e.loc_radius  || 300,
    locWfhDays: e.loc_wfh_days || null,   // e.g. "1,3" = Mon+Wed; null = any day
    // 201 file fields
    surname: e.surname || '', givenName: e.given_name || '', middleName: e.middle_name || '',
    addressPermanent: e.address_permanent || '', addressCurrent: e.address_current || '',
    sssNo: e.sss_no || '', philhealthNo: e.philhealth_no || '', pagibigNo: e.pagibig_no || '',
    dob: e.dob || '', civilStatus: e.civil_status || '', gender: e.gender || '',
    smoker: e.smoker || '', religion: e.religion || '',
    immediateSuperior: e.immediate_superior || '', endOfContract: e.end_of_contract || '', annualEvaluation: e.annual_evaluation || '',
    payslipNote: e.payslip_note || '',
    shiftDayOverrides: e.shift_day_overrides || '', shift_day_overrides: e.shift_day_overrides || '',
    includeInPayroll: e.include_in_payroll!==0
  };
}

// ─── ATTENDANCE / PAYROLL ──────────────────────────────────────────────────────
app.get('/api/attendance', requireAdminOrManagement, (req, res) => {
  const rows = db.prepare('SELECT * FROM attendance').all();
  // Convert to nested object format { period: { empId: {...} } }
  const result = {};
  for (const r of rows) {
    if (!result[r.period]) result[r.period] = {};
    result[r.period][r.employee_id] = {
      days: r.days, ot: r.ot, otNd: r.ot_nd, restDay: r.rest_day,
      restDayHrs: r.rest_day_hrs || 0, rdotHrs: r.rdot_hrs || 0, rdotAmt: r.rdot_amt || 0,
      lateHrs: r.late_hrs || 0, holidayHrs: r.holiday_hrs || 0, dm: r.dm, wht: r.wht,
      holiday: r.holiday, leave: r.leave_pay, commission: r.commission,
      otherAdd: r.other_add, otherDed: r.other_ded, late: r.late,
      periodDays: r.period_days || 13
    };
  }
  res.json(result);
});

app.post('/api/attendance', requireAdmin, (req, res) => {
  const { period, records } = req.body; // records: { empId: {...} }
  const upsert = db.prepare(`INSERT INTO attendance (employee_id, period, days, ot, ot_nd, rest_day, holiday, leave_pay, commission, other_add, other_ded, late, period_days, rest_day_hrs, rdot_hrs, rdot_amt, late_hrs, holiday_hrs, dm, wht, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(employee_id, period) DO UPDATE SET
    rest_day_hrs=COALESCE(excluded.rest_day_hrs, attendance.rest_day_hrs), rdot_hrs=COALESCE(excluded.rdot_hrs, attendance.rdot_hrs), rdot_amt=COALESCE(excluded.rdot_amt, attendance.rdot_amt),
    late_hrs=COALESCE(excluded.late_hrs, attendance.late_hrs), holiday_hrs=COALESCE(excluded.holiday_hrs, attendance.holiday_hrs), dm=COALESCE(excluded.dm, attendance.dm), wht=COALESCE(excluded.wht, attendance.wht),
    days=excluded.days, ot=excluded.ot, ot_nd=excluded.ot_nd, rest_day=excluded.rest_day,
    holiday=excluded.holiday, leave_pay=excluded.leave_pay, commission=excluded.commission,
    other_add=excluded.other_add, other_ded=excluded.other_ded, late=excluded.late,
    period_days=excluded.period_days, updated_at=datetime('now')`);
  const beforeRows = {};
  for (const r of db.prepare('SELECT * FROM attendance WHERE period = ?').all(period)) beforeRows[r.employee_id] = r;
  const saveAll = db.transaction((recs) => {
    for (const [empId, a] of Object.entries(recs)) {
      const opt = v => (v === undefined || v === null) ? null : (+v || 0);   // null = "not provided, keep what is stored"
      upsert.run(+empId, period, +a.days||0, +a.ot||0, +a.otNd||0, +a.restDay||0, +a.holiday||0, +a.leave||0, +a.commission||0, +a.otherAdd||0, +a.otherDed||0, +a.late||0, +a.periodDays||13, opt(a.restDayHrs), opt(a.rdotHrs), opt(a.rdotAmt), opt(a.lateHrs), opt(a.holidayHrs), opt(a.dm), opt(a.wht));
    }
  });
  saveAll(records);
  // Record only what actually CHANGED, per employee (an unchanged row saved again leaves no trace).
  const PAY_FIELDS = { days: 'days', ot: 'OT hrs', ot_nd: 'ND-OT hrs', rest_day_hrs: 'rest day hrs', rest_day: 'rest day ₱', rdot_hrs: 'RDOT hrs', rdot_amt: 'RDOT ₱', holiday_hrs: 'holiday hrs', holiday: 'holiday ₱',
    leave_pay: 'leave pay', commission: 'commission', other_add: 'other additions', other_ded: 'other deductions', late_hrs: 'late hrs', late: 'late ₱', dm: 'deminimis', wht: 'WHT', period_days: 'working days' };
  const show = (v) => v == null ? 'profile value' : Math.round(v * 10000) / 10000;
  let changedCount = 0, totalCount = 0;
  for (const empId of Object.keys(records || {})) {
    totalCount++;
    const was = beforeRows[empId] || null, now = db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND period = ?').get(+empId, period);
    if (!now) continue;
    const changes = {}, parts = [];
    for (const [col, label] of Object.entries(PAY_FIELDS)) {
      const a = was ? was[col] : (col === 'dm' || col === 'wht' ? null : 0), b = now[col];
      const same = (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 0.00005) || ((col !== 'dm' && col !== 'wht') && (+a || 0) === (+b || 0));
      if (!same) { changes[label] = [a == null ? null : Math.round(a * 10000) / 10000, b == null ? null : Math.round(b * 10000) / 10000]; parts.push(label + ' ' + show(a) + ' → ' + show(b)); }
    }
    if (!parts.length) continue;
    if (!was && parts.every(x => /→ 0$/.test(x) || /period_days|working days/.test(x))) continue;     // a brand-new, still-empty row is not news
    changedCount++;
    audit.event({ category: 'payroll', action: 'Payroll record changed', employeeId: +empId, summary: period + ': ' + parts.slice(0, 8).join('; ') + (parts.length > 8 ? '; +' + (parts.length - 8) + ' more' : ''),
                  details: { period, created: !was, changes } });
  }
  audit.note({ summary: 'Payroll saved for ' + period + ': ' + changedCount + ' of ' + totalCount + ' record(s) changed', details: { period, changed: changedCount, total: totalCount } });
  res.json({ success: true });
});

// Migrate attendance table — add period_days column if missing
try {
  db.exec(`ALTER TABLE attendance ADD COLUMN period_days INTEGER DEFAULT 13`);
} catch(e) {}
// Regular Restday hours, and RDOT (rest day overtime) hours + amount — shown as their own payslip lines
try { db.exec(`ALTER TABLE attendance ADD COLUMN rest_day_hrs REAL DEFAULT 0`); } catch(e) {}
try { db.exec(`ALTER TABLE attendance ADD COLUMN rdot_hrs REAL DEFAULT 0`); } catch(e) {}
try { db.exec(`ALTER TABLE attendance ADD COLUMN rdot_amt REAL DEFAULT 0`); } catch(e) {}
try { db.exec(`ALTER TABLE attendance ADD COLUMN late_hrs REAL DEFAULT 0`); } catch(e) {}
try { db.exec(`ALTER TABLE attendance ADD COLUMN holiday_hrs REAL DEFAULT 0`); } catch(e) {}
try { db.exec(`ALTER TABLE attendance ADD COLUMN dm REAL`); } catch(e) {}      // Deminimis for this period (NULL = use the profile value)
try { db.exec(`ALTER TABLE attendance ADD COLUMN wht REAL`); } catch(e) {}     // Withholding tax for this period (NULL = use the profile value)

// Migrate existing time_logs table — add break columns if missing
try {
  db.exec(`ALTER TABLE time_logs ADD COLUMN lunch_out TEXT`);
} catch(e) {}
try {
  db.exec(`ALTER TABLE time_logs ADD COLUMN lunch_in TEXT`);
} catch(e) {}
try {
  db.exec(`ALTER TABLE time_logs ADD COLUMN merienda_out TEXT`);
} catch(e) {}
try {
  db.exec(`ALTER TABLE time_logs ADD COLUMN merienda_in TEXT`);
} catch(e) {}

// Migrate employees table — add shift_id if missing
try {
  db.exec(`ALTER TABLE employees ADD COLUMN shift_id INTEGER`);
} catch(e) {}

// Migrate existing leave_records table — add half_day if missing
// (older databases created before half-day leave support was added)
try {
  db.exec(`ALTER TABLE leave_records ADD COLUMN half_day INTEGER DEFAULT 0`);
} catch(e) {}

// Migrate employees table — add location policy columns if missing
try { db.exec(`ALTER TABLE employees ADD COLUMN loc_policy TEXT DEFAULT 'office'`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN loc_lat REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN loc_lng REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN loc_radius INTEGER DEFAULT 300`); } catch(e) {}
// Comma-separated day numbers: 0=Sun,1=Mon,2=Tue,3=Wed,4=Thu,5=Fri,6=Sat
// Empty/null = no day restriction (WFH allowed any day)
try { db.exec(`ALTER TABLE employees ADD COLUMN loc_wfh_days TEXT`); } catch(e) {}

// Migrate employees table — add 201 file fields (name split, government ID
// numbers, personal details, split addresses, employment details) if missing
try { db.exec(`ALTER TABLE employees ADD COLUMN surname TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN given_name TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN middle_name TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN sss_no TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN philhealth_no TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN pagibig_no TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN dob TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN civil_status TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN gender TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN smoker TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN religion TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN address_permanent TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN address_current TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN immediate_superior TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN end_of_contract TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN annual_evaluation TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN payslip_note TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN include_in_payroll INTEGER DEFAULT 1`); } catch(e) {}
try { db.exec(`ALTER TABLE employees ADD COLUMN shift_day_overrides TEXT`); } catch(e) {}
// Early Bird credit (days) — tracked per employee next to the VL / SL balances
try { db.exec(`ALTER TABLE employees ADD COLUMN early_bird_bal REAL DEFAULT 0`); } catch(e) {}

// Migrate time_logs table — add GPS columns for audit trail
try { db.exec(`ALTER TABLE time_logs ADD COLUMN lat REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN lng REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN accuracy REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN timeout_lat REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN timeout_lng REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN timeout_accuracy REAL`); } catch(e) {}
// Per-punch GPS for lunch and merienda
try { db.exec(`ALTER TABLE time_logs ADD COLUMN lunch_out_lat REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN lunch_out_lng REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN lunch_in_lat REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN lunch_in_lng REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN merienda_out_lat REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN merienda_out_lng REAL`); } catch(e) {}
// Overtime punches (after the regular Time Out) and the supervisor's decision on them.
for (const col of ['ot_in TEXT', 'ot_out TEXT', 'ot_in_lat REAL', 'ot_in_lng REAL', 'ot_out_lat REAL', 'ot_out_lng REAL',
                   'ot_status TEXT', 'ot_decided_by TEXT', 'ot_decided_at TEXT', 'ot_remarks TEXT', 'ot_reason TEXT', 'ot_requested_at TEXT']) {
  try { db.exec('ALTER TABLE time_logs ADD COLUMN ' + col); } catch (e) { /* already there */ }
}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN merienda_in_lat REAL`); } catch(e) {}
try { db.exec(`ALTER TABLE time_logs ADD COLUMN merienda_in_lng REAL`); } catch(e) {}


// ─── ONE-TIME ADMIN FIX: Villanueva Gerald time logs ─────────────────────────
app.get('/api/admin/fix-gerald-timelogs', (req, res) => {
  try {
    const emp = db.prepare("SELECT id, name FROM employees WHERE UPPER(name) LIKE '%VILLANUEVA%' AND UPPER(name) LIKE '%GERALD%'").get();
    if (!emp) {
      const all = db.prepare("SELECT id, name FROM employees").all();
      return res.json({ success: false, error: 'Employee not found', allEmployees: all.map(e => e.name) });
    }

    const id = emp.id;

    // First: show ALL existing rows for Jun 1-4 so we can see what's there
    const existing = db.prepare('SELECT id, log_date, time_in, lunch_out, lunch_in, merienda_out, merienda_in, time_out FROM time_logs WHERE employee_id=? AND log_date IN (?,?,?,?) ORDER BY log_date, id')
      .all(id, '2026-06-01','2026-06-02','2026-06-03','2026-06-04');

    const entries = [
      { date: '2026-06-01', time_in: '07:00:00 AM', lunch_out: '12:15:00 PM', lunch_in: '01:10:00 PM', merienda_out: '03:30:00 PM', merienda_in: '03:54:00 PM', time_out: '06:03:00 PM' },
      { date: '2026-06-02', time_in: '07:04:00 AM', lunch_out: '12:20:00 PM', lunch_in: '01:18:00 PM', merienda_out: '03:33:00 PM', merienda_in: '03:59:00 PM', time_out: '06:14:00 PM' },
      { date: '2026-06-03', time_in: '07:57:00 AM', lunch_out: '12:49:00 PM', lunch_in: '01:40:00 PM', merienda_out: null,           merienda_in: null,           time_out: '07:03:00 PM' },
      { date: '2026-06-04', time_in: '07:07:00 AM', lunch_out: null,           lunch_in: null,           merienda_out: null,           merienda_in: null,           time_out: null          },
    ];

    const results = [];
    for (const e of entries) {
      // Update EVERY row for this date (covers duplicates)
      const info = db.prepare('UPDATE time_logs SET time_in=?, lunch_out=?, lunch_in=?, merienda_out=?, merienda_in=?, time_out=? WHERE employee_id=? AND log_date=?')
        .run(e.time_in, e.lunch_out, e.lunch_in, e.merienda_out, e.merienda_in, e.time_out, id, e.date);
      if (info.changes === 0) {
        // No row exists — insert one
        db.prepare('INSERT INTO time_logs (employee_id, log_date, time_in, lunch_out, lunch_in, merienda_out, merienda_in, time_out) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, e.date, e.time_in, e.lunch_out, e.lunch_in, e.merienda_out, e.merienda_in, e.time_out);
        results.push({ date: e.date, action: 'inserted', now: e.time_in });
      } else {
        results.push({ date: e.date, action: 'updated', rowsChanged: info.changes, now: e.time_in });
      }
    }

    res.json({ success: true, employee: emp.name, employeeId: id, existingRowsBefore: existing, updates: results });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ─── TIME LOGS ────────────────────────────────────────────────────────────────
// Get logs — admin gets all with filters, employees/supervisors get their own
app.get('/api/timelogs', requireAuth, (req, res) => {
  let rows;
  if (['admin','admin_readonly','hr_intern'].includes(req.session.user.role)) {
    const { employee_id, from, to } = req.query;
    let q = 'SELECT t.*, e.name as emp_name FROM time_logs t JOIN employees e ON t.employee_id=e.id WHERE 1=1';
    const params = [];
    if (employee_id) { q += ' AND t.employee_id=?'; params.push(employee_id); }
    if (from) { q += ' AND t.log_date>=?'; params.push(from); }
    if (to) { q += ' AND t.log_date<=?'; params.push(to); }
    q += ' ORDER BY t.log_date DESC, t.id ASC';
    rows = db.prepare(q).all(...params);
  } else {
    const empId = req.session.user.employee_id;
    if (!empId) return res.json([]);
    rows = db.prepare('SELECT t.*, e.name as emp_name FROM time_logs t JOIN employees e ON t.employee_id=e.id WHERE t.employee_id=? ORDER BY t.log_date DESC, t.id ASC LIMIT 60').all(empId);
  }
  res.json(rows);
});

// EDIT an existing time log record (admin only) — used by the "Edit" action
// on the Employee Time Logs page in admin.html to correct a punch.
app.patch('/api/timelogs/:id', requireAdminOrHrIntern, (req, res) => {
  const row = db.prepare('SELECT * FROM time_logs WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ success: false, error: 'Time log record not found.' });
  const { time_in = null, lunch_out = null, lunch_in = null, merienda_out = null, merienda_in = null, time_out = null } = req.body;
  db.prepare('UPDATE time_logs SET time_in=?, lunch_out=?, lunch_in=?, merienda_out=?, merienda_in=?, time_out=? WHERE id=?')
    .run(time_in, lunch_out, lunch_in, merienda_out, merienda_in, time_out, req.params.id);
  applyOtEdit(req.params.id, req.body);
  res.json({ success: true });
});

// FILE a manual time log entry (admin only) — used by the "File Punch" action
// on an Absent day in admin.html, or to create a record where none exists yet.
// If a row already exists for this employee/date it's updated instead of
// duplicated (time_logs has no unique constraint on employee_id+log_date,
// since normal punching can legitimately create more than one row per day).
app.post('/api/timelogs', requireAdminOrHrIntern, (req, res) => {
  const { employee_id, log_date, time_in = null, lunch_out = null, lunch_in = null, merienda_out = null, merienda_in = null, time_out = null } = req.body;
  if (!employee_id || !log_date) return res.status(400).json({ success: false, error: 'employee_id and log_date are required.' });
  const emp = db.prepare('SELECT id FROM employees WHERE id=?').get(employee_id);
  if (!emp) return res.status(404).json({ success: false, error: 'Employee not found.' });

  const existing = db.prepare('SELECT id FROM time_logs WHERE employee_id=? AND log_date=?').get(employee_id, log_date);
  if (existing) {
    db.prepare('UPDATE time_logs SET time_in=?, lunch_out=?, lunch_in=?, merienda_out=?, merienda_in=?, time_out=? WHERE id=?')
      .run(time_in, lunch_out, lunch_in, merienda_out, merienda_in, time_out, existing.id);
    applyOtEdit(existing.id, req.body);
    return res.json({ success: true, id: existing.id });
  }
  const info = db.prepare('INSERT INTO time_logs (employee_id, log_date, time_in, lunch_out, lunch_in, merienda_out, merienda_in, time_out) VALUES (?,?,?,?,?,?,?,?)')
    .run(employee_id, log_date, time_in, lunch_out, lunch_in, merienda_out, merienda_in, time_out);
  applyOtEdit(info.lastInsertRowid, req.body);
  res.json({ success: true, id: info.lastInsertRowid });
});

// Helper: get today's date in Philippine Time (UTC+8)
function todayPH() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }); // returns YYYY-MM-DD
}
// Helper: get today's active punch row (no time_out yet)
function getTodayRow(empId) {
  const today = todayPH();
  return { today, row: db.prepare('SELECT * FROM time_logs WHERE employee_id=? AND log_date=? ORDER BY id DESC LIMIT 1').get(empId, today) };
}
function nowPH() {
  return new Date().toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
}


// ─── OVERTIME ─────────────────────────────────────────────────────────────────
// The employee files an OT request on the day, only between 7:00 AM and 3:30 PM (before the OT is worked). Once a request exists
// they can punch OT In / OT Out after the regular Time Out. The supervisor (or an admin) can approve or deny at any time;
// only Approved OT counts.
const OT_REQ_FROM_MIN = 7 * 60, OT_REQ_TO_MIN = 15 * 60 + 30;
function yesterdayPH() { return new Date(Date.now() + 8 * 3600e3 - 86400e3).toISOString().slice(0, 10); }
function clockToMin(str) {                       // '05:32:00 PM' → minutes since midnight
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i.exec(String(str || '').trim());
  if (!m) return null;
  let h = +m[1]; const ap = (m[3] || '').toUpperCase();
  if (ap === 'PM' && h < 12) h += 12; if (ap === 'AM' && h === 12) h = 0;
  return h * 60 + (+m[2]);
}
function otMinutes(inStr, outStr) {              // overtime past midnight counts as the next day
  const a = clockToMin(inStr), b = clockToMin(outStr);
  if (a == null || b == null) return null;
  return b >= a ? b - a : b + 1440 - a;
}
// Admin / HR edits of a time log: OT times are only touched when the request carries them. Changing the times of an
// already-decided OT puts it back to Pending so the supervisor sees the corrected hours.
function applyOtEdit(id, body) {
  const has = (k) => body && Object.prototype.hasOwnProperty.call(body, k);
  if (!has('ot_in') && !has('ot_out')) return;
  const row = db.prepare('SELECT * FROM time_logs WHERE id=?').get(id);
  if (!row) return;
  const nz = (v) => (v === undefined || v === null || String(v).trim() === '') ? null : String(v).trim();
  const oi = has('ot_in') ? nz(body.ot_in) : row.ot_in, oo = has('ot_out') ? nz(body.ot_out) : row.ot_out;
  if (!oi && !oo) {                     // times cleared: drop the punches but keep a filed request (status / reason) as it is
    if (row.ot_in || row.ot_out) db.prepare('UPDATE time_logs SET ot_in=NULL, ot_out=NULL, ot_in_lat=NULL, ot_in_lng=NULL, ot_out_lat=NULL, ot_out_lng=NULL WHERE id=?').run(id);
    return;
  }
  const changed = clockToMin(oi) !== clockToMin(row.ot_in) || clockToMin(oo) !== clockToMin(row.ot_out);
  if (changed || !row.ot_status) {
    db.prepare("UPDATE time_logs SET ot_in=?, ot_out=?, ot_status='Pending', ot_decided_by=NULL, ot_decided_at=NULL, ot_remarks=NULL WHERE id=?").run(oi, oo, id);
  }
}
app.post('/api/timelogs/ot-request', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const nowMin = clockToMin(nowPH());
  if (nowMin == null || nowMin < OT_REQ_FROM_MIN || nowMin > OT_REQ_TO_MIN) return res.json({ success: false, error: 'Overtime can only be requested between 7:00 AM and 3:30 PM.' });
  const { row } = getTodayRow(empId);
  if (!row || !row.time_in) return res.json({ success: false, error: 'Time in first, then request overtime.' });
  if (row.ot_status) return res.json({ success: false, error: 'You already requested overtime today (' + row.ot_status + ').' });
  const reason = String((req.body || {}).reason || '').trim().slice(0, 300);
  if (!reason) return res.json({ success: false, error: 'Please enter the reason for the overtime.' });
  const now = nowPH();
  db.prepare("UPDATE time_logs SET ot_status='Pending', ot_reason=?, ot_requested_at=? WHERE id=?").run(reason, now, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'ot-request', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: todayPH() });
  audit.note({ employeeId: empId, summary: 'Overtime requested for ' + todayPH() + ': ' + reason, details: { timeLogId: row.id, reason } });
  res.json({ success: true, time: now });
});
app.post('/api/timelogs/ot-in', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const { row } = getTodayRow(empId);
  if (!row || !row.time_in || !row.time_out) return res.json({ success: false, error: 'Time out of your regular shift first, then punch OT In.' });
  if (!row.ot_status) return res.json({ success: false, error: 'File an overtime request first (allowed 7:00 AM to 3:30 PM).' });
  if (row.ot_status === 'Denied') return res.json({ success: false, error: 'Your overtime request was denied.' });
  if (row.ot_in) return res.json({ success: false, error: 'OT In already recorded for today.' });
  const now = nowPH();
  const { lat = null, lng = null } = req.body;
  db.prepare("UPDATE time_logs SET ot_in=?, ot_in_lat=?, ot_in_lng=? WHERE id=?").run(now, lat, lng, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'ot-in', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: todayPH(), lat, lng });
  res.json({ success: true, time: now });
});
app.post('/api/timelogs/ot-out', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  // The open OT may have started yesterday evening and run past midnight, so look it up by itself, not via today's row.
  const row = db.prepare('SELECT * FROM time_logs WHERE employee_id=? AND ot_in IS NOT NULL AND ot_out IS NULL ORDER BY id DESC LIMIT 1').get(empId);
  if (!row) return res.json({ success: false, error: 'No OT In recorded yet.' });
  if (row.log_date !== todayPH() && row.log_date !== yesterdayPH()) return res.json({ success: false, error: 'That OT In is from an earlier day. Please ask HR to correct it.' });
  const now = nowPH();
  const { lat = null, lng = null } = req.body;
  db.prepare("UPDATE time_logs SET ot_out=?, ot_out_lat=?, ot_out_lng=? WHERE id=?").run(now, lat, lng, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'ot-out', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: row.log_date, lat, lng });
  res.json({ success: true, time: now, minutes: otMinutes(row.ot_in, now) });
});
// Supervisor (own team) / admin (everyone): the OT list, newest first
app.get('/api/my/overtime', requireAdminOrSupervisor, (req, res) => {
  let empIds;
  if (isAdminRole(req.session.user.role)) empIds = db.prepare('SELECT id FROM employees WHERE active=1').all().map(e => e.id);
  else empIds = db.prepare('SELECT employee_id FROM supervisor_subordinates WHERE supervisor_user_id=?').all(req.session.user.id).map(r => r.employee_id);
  if (!empIds.length) return res.json([]);
  const ph = empIds.map(() => '?').join(','), today = todayPH(), admin = isAdminRole(req.session.user.role);
  const rows = db.prepare(`SELECT t.*, e.name AS emp_name, e.pos AS emp_pos, e.dept AS emp_dept FROM time_logs t JOIN employees e ON t.employee_id=e.id
                           WHERE t.employee_id IN (${ph}) AND (t.ot_in IS NOT NULL OR t.ot_status IS NOT NULL) ORDER BY t.log_date DESC, t.id DESC LIMIT 300`).all(...empIds);
  res.json(rows.map(r => ({
    id: r.id, empId: r.employee_id, empName: r.emp_name, empPos: r.emp_pos || '', empDept: r.emp_dept || '',
    date: r.log_date, otIn: r.ot_in || null, otOut: r.ot_out || null, minutes: r.ot_out ? otMinutes(r.ot_in, r.ot_out) : null,
    status: r.ot_status || 'Pending', decidedBy: r.ot_decided_by || null, decidedAt: r.ot_decided_at || null, remarks: r.ot_remarks || '',
    reason: r.ot_reason || '', requestedAt: r.ot_requested_at || null,
    canDecide: true   // approval is allowed at any time
  })));
});
app.put('/api/my/overtime/:id', requireAdminOrSupervisor, (req, res) => {
  const { status, remarks } = req.body || {};
  if (!['Approved', 'Denied'].includes(status)) return res.json({ success: false, error: 'Invalid status' });
  const rec = db.prepare('SELECT * FROM time_logs WHERE id=?').get(req.params.id);
  if (!rec || !rec.ot_status) return res.json({ success: false, error: 'Overtime request not found' });
  const admin = isAdminRole(req.session.user.role);
  if (!admin) {
    const isSub = db.prepare('SELECT id FROM supervisor_subordinates WHERE supervisor_user_id=? AND employee_id=?').get(req.session.user.id, rec.employee_id);
    if (!isSub) return res.status(403).json({ success: false, error: 'Not your subordinate' });
  }
  const before = rec.ot_status || 'Pending';
  const by = req.session.user.name || req.session.user.username || ('user ' + req.session.user.id);
  db.prepare("UPDATE time_logs SET ot_status=?, ot_decided_by=?, ot_decided_at=datetime('now'), ot_remarks=? WHERE id=?")
    .run(status, by, String(remarks || '').slice(0, 300), rec.id);
  audit.note({ employeeId: rec.employee_id, summary: 'Overtime ' + rec.log_date + (rec.ot_out ? ' (' + otMinutes(rec.ot_in, rec.ot_out) + ' min)' : '') + ': ' + before + ' → ' + status,
    details: { timeLogId: rec.id, date: rec.log_date, otIn: rec.ot_in, otOut: rec.ot_out, from: before, to: status } });
  res.json({ success: true });
});

// TIME IN — always creates a new row for the day
app.post('/api/timelogs/timein', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const { today, row } = getTodayRow(empId);
  // If there's already an unfinished row, block
  if (row && !row.time_out) {
    return res.json({ success: false, error: 'Already timed in. Please time out first.' });
  }

  // WFH day restriction — on non-WFH days, allow normal office punch-in (do not block)
  const emp = db.prepare('SELECT name, pos, dept, loc_policy, loc_wfh_days FROM employees WHERE id=?').get(empId);
  // (No action needed here — GPS validation is enforced client-side.
  //  Employees with a WFH schedule who come to the office on non-WFH days
  //  are simply treated as regular office attendees for that day.)

  const now = nowPH();
  const { lat = null, lng = null, accuracy = null } = req.body;
  db.prepare('INSERT INTO time_logs (employee_id, log_date, time_in, lat, lng, accuracy) VALUES (?,?,?,?,?,?)').run(empId, today, now, lat, lng, accuracy);
  broadcastPunch({ type: 'punch', event: 'timein', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: today });
  res.json({ success: true, time: now });
});

// LUNCH OUT
app.post('/api/timelogs/lunch-out', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const { row } = getTodayRow(empId);
  if (!row || !row.time_in || row.time_out) return res.json({ success: false, error: 'No active shift found.' });
  if (row.lunch_out) return res.json({ success: false, error: 'Lunch Out already recorded.' });
  const now = nowPH();
  const { lat = null, lng = null } = req.body;
  db.prepare('UPDATE time_logs SET lunch_out=?, lunch_out_lat=?, lunch_out_lng=? WHERE id=?').run(now, lat, lng, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'lunch-out', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: todayPH(), lat, lng });
  res.json({ success: true, time: now });
});

// LUNCH IN
app.post('/api/timelogs/lunch-in', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const { row } = getTodayRow(empId);
  if (!row || !row.lunch_out) return res.json({ success: false, error: 'No Lunch Out recorded yet.' });
  if (row.lunch_in) return res.json({ success: false, error: 'Lunch In already recorded.' });
  const now = nowPH();
  const { lat = null, lng = null } = req.body;
  db.prepare('UPDATE time_logs SET lunch_in=?, lunch_in_lat=?, lunch_in_lng=? WHERE id=?').run(now, lat, lng, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'lunch-in', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: todayPH(), lat, lng });
  res.json({ success: true, time: now });
});

// MERIENDA OUT
app.post('/api/timelogs/merienda-out', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const { row } = getTodayRow(empId);
  if (!row || !row.time_in || row.time_out) return res.json({ success: false, error: 'No active shift found.' });
  if (row.merienda_out) return res.json({ success: false, error: 'Merienda Out already recorded.' });
  const now = nowPH();
  const { lat = null, lng = null } = req.body;
  db.prepare('UPDATE time_logs SET merienda_out=?, merienda_out_lat=?, merienda_out_lng=? WHERE id=?').run(now, lat, lng, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'merienda-out', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: todayPH(), lat, lng });
  res.json({ success: true, time: now });
});

// MERIENDA IN
app.post('/api/timelogs/merienda-in', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const { row } = getTodayRow(empId);
  if (!row || !row.merienda_out) return res.json({ success: false, error: 'No Merienda Out recorded yet.' });
  if (row.merienda_in) return res.json({ success: false, error: 'Merienda In already recorded.' });
  const now = nowPH();
  const { lat = null, lng = null } = req.body;
  db.prepare('UPDATE time_logs SET merienda_in=?, merienda_in_lat=?, merienda_in_lng=? WHERE id=?').run(now, lat, lng, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'merienda-in', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: todayPH(), lat, lng });
  res.json({ success: true, time: now });
});

// TIME OUT
app.post('/api/timelogs/timeout', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const { row } = getTodayRow(empId);
  if (!row || !row.time_in) return res.json({ success: false, error: 'No active time-in found for today.' });
  if (row.time_out) return res.json({ success: false, error: 'Already timed out for today.' });
  const now = nowPH();
  const { lat = null, lng = null, accuracy = null } = req.body;
  // Store timeout GPS in dedicated columns; timein GPS is preserved in lat/lng/accuracy
  db.prepare('UPDATE time_logs SET time_out=?, timeout_lat=?, timeout_lng=?, timeout_accuracy=? WHERE id=?').run(now, lat, lng, accuracy, row.id);
  const emp = db.prepare('SELECT name, pos, dept FROM employees WHERE id=?').get(empId);
  broadcastPunch({ type: 'punch', event: 'timeout', employeeId: empId, empName: emp ? emp.name : '', empPos: emp ? emp.pos : '', empDept: emp ? emp.dept : '', time: now, logDate: todayPH() });
  res.json({ success: true, time: now });
});

// STATUS — returns full punch state for today
app.get('/api/timelogs/status', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  const blank = { timeIn: null, lunchOut: null, lunchIn: null, meriendaOut: null, meriendaIn: null, timeOut: null, otIn: null, otOut: null, otStatus: null, otReason: '' };
  if (!empId) return res.json(blank);
  const today = todayPH();
  // Get the LATEST row for today
  const row = db.prepare('SELECT * FROM time_logs WHERE employee_id=? AND log_date=? ORDER BY id DESC LIMIT 1').get(empId, today);
  // An OT that began yesterday evening and is still open (past midnight) is shown as today's OT
  const ot = (row && (row.ot_in || row.ot_status)) ? row
    : db.prepare('SELECT * FROM time_logs WHERE employee_id=? AND log_date=? AND ot_in IS NOT NULL AND ot_out IS NULL ORDER BY id DESC LIMIT 1').get(empId, yesterdayPH());
  const nowM = clockToMin(nowPH()), otPart = { otCanRequest: nowM != null && nowM >= OT_REQ_FROM_MIN && nowM <= OT_REQ_TO_MIN, otIn: ot ? ot.ot_in : null, otOut: ot ? ot.ot_out || null : null, otStatus: ot ? ot.ot_status || (ot.ot_in ? 'Pending' : null) : null, otReason: ot ? ot.ot_reason || '' : '' };
  if (!row) return res.json({ ...blank, ...otPart });
  res.json({
    timeIn:      row.time_in      || null,
    lunchOut:    row.lunch_out    || null,
    lunchIn:     row.lunch_in     || null,
    meriendaOut: row.merienda_out || null,
    meriendaIn:  row.merienda_in  || null,
    timeOut:     row.time_out     || null,
    ...otPart
  });
});

// ─── LEAVE ────────────────────────────────────────────────────────────────────
app.get('/api/leave', requireAuth, (req, res) => {
  const role = req.session.user.role;
  // Admin, Management, HR Intern: all leaves (HR Intern is read-only — enforced
  // by requireAdmin/requireAdminOrSupervisor on every mutation route below,
  // not by anything client-side)
  if (['admin','admin_readonly','management','hr_intern'].includes(role)) {
    const rows = db.prepare('SELECT l.*, e.name as emp_name FROM leave_records l JOIN employees e ON l.employee_id=e.id ORDER BY l.filed_at DESC').all();
    return res.json(rows.map(r => ({ id: r.id, empId: r.employee_id, empName: r.emp_name, type: r.type, from: r.from_date, to: r.to_date, days: r.days, reason: r.reason, status: r.status, pay: r.pay, halfDay: !!r.half_day, filedAt: r.filed_at })));
  }
  // Employee/Supervisor: only their own leaves
  const empId = req.session.user.employee_id;
  if (!empId) return res.json([]);
  const rows = db.prepare('SELECT l.*, e.name as emp_name FROM leave_records l JOIN employees e ON l.employee_id=e.id WHERE l.employee_id=? ORDER BY l.filed_at DESC').all(empId);
  return res.json(rows.map(r => ({ id: r.id, empId: r.employee_id, empName: r.emp_name, type: r.type, from: r.from_date, to: r.to_date, days: r.days, reason: r.reason, status: r.status, pay: r.pay, halfDay: !!r.half_day, filedAt: r.filed_at })));
});

// Employee self-service: file own leave (status always Pending)
app.post('/api/leave/file', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const l = req.body;
  if (!l.from || !l.to) return res.json({ success: false, error: 'Date from and to are required' });
  const pay = (l.pay === 'Without Pay') ? 'Without Pay' : 'With Pay'; // default to With Pay for safety
  const halfDay = l.halfDay ? 1 : 0;
  const r = db.prepare('INSERT INTO leave_records (employee_id, type, from_date, to_date, days, reason, status, pay, half_day) VALUES (?,?,?,?,?,?,?,?,?)').run(empId, l.type, l.from, l.to, +l.days||0, l.reason||'', 'Pending', pay, halfDay);
  // Filing does NOT touch the balance: the leave starts Pending. Its days are deducted only when it is APPROVED
  // (PUT /api/my/leaves/:id or PUT /api/leave/:id) and given back if an approved leave is later denied, edited or deleted.
  audit.note({ employeeId: empId, summary: 'Leave #' + r.lastInsertRowid + ' filed: ' + l.type + ', ' + l.from + ' to ' + l.to + ', ' + (+l.days||0) + ' day(s), ' + pay, details: { leaveId: r.lastInsertRowid } });
  res.json({ success: true, id: r.lastInsertRowid });
});

// Employee self-service: cancel own pending leave
app.delete('/api/leave/mine/:id', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ success: false, error: 'No employee linked to account' });
  const rec = db.prepare('SELECT * FROM leave_records WHERE id=? AND employee_id=?').get(req.params.id, empId);
  if (!rec) return res.json({ success: false, error: 'Record not found' });
  if (rec.status !== 'Pending') return res.json({ success: false, error: 'Only pending leaves can be cancelled' });
  db.prepare('DELETE FROM leave_records WHERE id=?').run(req.params.id);
  // A Pending leave holds no days, so there is nothing to give back when it is cancelled.
  audit.note({ employeeId: empId, summary: 'Leave #' + rec.id + ' cancelled (' + rec.type + ', ' + rec.days + ' day(s))', details: { leaveId: rec.id } });
  res.json({ success: true });
});

// Employee self-service: get own leave balance
app.get('/api/leave/balance', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json({ vlBal: 0, slBal: 0, earlyBirdBal: 0 });
  const emp = db.prepare('SELECT vl_bal, sl_bal, early_bird_bal FROM employees WHERE id=?').get(empId);
  if (!emp) return res.json({ vlBal: 0, slBal: 0, earlyBirdBal: 0 });
  res.json({ vlBal: emp.vl_bal, slBal: emp.sl_bal, earlyBirdBal: emp.early_bird_bal || 0 });
});


// ─── LEAVE CREDITS (Vacation Leave VL / Sick Leave SL) ──────────────────────────────
// A credit is a number of days ADDED to an employee's VL or SL balance (employees.vl_bal /
// sl_bal — the same balance that filing a leave draws down), kept as a history entry so people
// can see what was credited, when and why. Only a full admin can add or void credits (a
// read-only admin can read them); employees and supervisors can read their own.
// Voiding a mistaken credit takes those days back off the balance (never below zero).
db.exec(`
  CREATE TABLE IF NOT EXISTS leave_credits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    days REAL NOT NULL,
    credit_date TEXT NOT NULL,
    reason TEXT DEFAULT '',
    added_by TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    voided INTEGER DEFAULT 0,
    voided_by TEXT DEFAULT '',
    voided_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_leave_credits_emp ON leave_credits(employee_id);
`);
function lcToday() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function lcValidate(b) {
  b = b || {};
  const t = String(b.type || '').toUpperCase();
  const type = (t === 'VL' || t.includes('VACATION')) ? 'VL' : (t === 'SL' || t.includes('SICK')) ? 'SL' : null;
  if (!type) throw new Error('Choose a credit type: VL (Vacation Leave) or SL (Sick Leave).');
  const days = Number(b.days);
  if (!Number.isFinite(days) || days <= 0) throw new Error('Enter the number of days to add (more than 0).');
  if (days > 365) throw new Error('That is more than 365 days — please check the number.');
  let date = b.date ? String(b.date).trim() : lcToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date + 'T00:00:00Z'))) throw new Error('Enter a valid credit date.');
  return { type, days: Math.round(days * 100) / 100, date, reason: String(b.reason || '').trim().slice(0, 200) };
}
const LC_COL = { VL: 'vl_bal', SL: 'sl_bal' };
function mapCredit(c) {
  return { id: c.id, employee_id: c.employee_id, empName: c.emp_name || '', type: c.type, days: c.days, date: c.credit_date,
           reason: c.reason || '', addedBy: c.added_by || '', createdAt: c.created_at, voided: !!c.voided, voidedBy: c.voided_by || '', voidedAt: c.voided_at || '' };
}
// Full history for admins (optionally ?employee_id= &type=VL|SL &year=2026)
app.get('/api/leave-credits', requireAdmin, (req, res) => {
  const where = [], args = [];
  if (req.query.employee_id) { where.push('c.employee_id = ?'); args.push(+req.query.employee_id); }
  if (req.query.type) { where.push('c.type = ?'); args.push(String(req.query.type).toUpperCase()); }
  if (req.query.year) { where.push("strftime('%Y', c.credit_date) = ?"); args.push(String(req.query.year)); }
  const rows = db.prepare(`SELECT c.*, e.name AS emp_name FROM leave_credits c LEFT JOIN employees e ON e.id = c.employee_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.credit_date DESC, c.id DESC LIMIT 2000`).all(...args);
  res.json(rows.map(mapCredit));
});
// An employee's / supervisor's own credits (voided ones are left out — they no longer count)
app.get('/api/leave-credits/mine', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json([]);
  const rows = db.prepare('SELECT * FROM leave_credits WHERE employee_id = ? AND voided = 0 ORDER BY credit_date DESC, id DESC LIMIT 500').all(empId);
  res.json(rows.map(c => ({ id: c.id, type: c.type, days: c.days, date: c.credit_date, reason: c.reason || '' })));
});
// Add credit to ONE employee ({employee_ids:[id]}) or EVERY active employee ({all_active:true}; interns are skipped)
app.post('/api/leave-credits', requireAdmin, (req, res) => {
  let v; try { v = lcValidate(req.body); } catch (e) { return res.status(400).json({ success: false, error: e.message }); }
  const b = req.body || {};
  let ids;
  if (b.all_active) {
    ids = db.prepare("SELECT id FROM employees WHERE active = 1 AND LOWER(COALESCE(type,'')) <> 'intern'").all().map(r => r.id);
    if (!ids.length) return res.status(400).json({ success: false, error: 'There are no active employees to credit.' });
  } else {
    ids = Array.isArray(b.employee_ids) ? [...new Set(b.employee_ids.map(Number).filter(Number.isInteger))] : [];
    if (!ids.length) return res.status(400).json({ success: false, error: 'Choose an employee.' });
    if (ids.length > 1000) return res.status(400).json({ success: false, error: 'Too many employees at once.' });
  }
  const who = req.session.user.username || '';
  const col = LC_COL[v.type];
  const added = [], skipped = [];
  db.transaction(() => {
    for (const id of ids) {
      const e = db.prepare('SELECT id, type, active FROM employees WHERE id = ?').get(id);
      if (!e) { skipped.push({ employee_id: id, reason: 'Employee not found.' }); continue; }
      if (!e.active) { skipped.push({ employee_id: id, reason: 'This employee is no longer active.' }); continue; }
      if (String(e.type || '').toLowerCase() === 'intern') { skipped.push({ employee_id: id, reason: 'Leave credits are not tracked for interns.' }); continue; }
      const balBefore = (db.prepare(`SELECT ${col} AS b FROM employees WHERE id = ?`).get(id) || {}).b;
      db.prepare(`UPDATE employees SET ${col} = ROUND(COALESCE(${col}, 0) + ?, 2) WHERE id = ?`).run(v.days, id);
      db.prepare('INSERT INTO leave_credits (employee_id, type, days, credit_date, reason, added_by) VALUES (?,?,?,?,?,?)').run(id, v.type, v.days, v.date, v.reason, who);
      const balAfter = (db.prepare(`SELECT ${col} AS b FROM employees WHERE id = ?`).get(id) || {}).b;
      audit.event({ category: 'leave', action: 'Leave balance changed', employeeId: id, summary: v.type + ' +' + v.days + ' (' + balBefore + ' → ' + balAfter + ') — credit added' + (v.reason ? ': ' + v.reason : ''),
                    details: { balance: v.type, before: balBefore, after: balAfter, days: v.days, creditDate: v.date, reason: v.reason } });
      added.push(id);
    }
  })();
  if (!added.length) return res.status(400).json({ success: false, error: (skipped[0] && skipped[0].reason) || 'Nothing was added.' });
  res.json({ success: true, added: added.length, skipped });
});
// Void a mistaken credit: it stays in the history (marked voided) and its days come back off the balance
app.post('/api/leave-credits/:id/void', requireAdmin, (req, res) => {
  const c = db.prepare('SELECT * FROM leave_credits WHERE id = ?').get(req.params.id);
  if (!c) return res.status(404).json({ success: false, error: 'Credit not found.' });
  if (c.voided) return res.status(400).json({ success: false, error: 'This credit was already voided.' });
  const col = LC_COL[c.type];
  const voidBefore = (db.prepare(`SELECT ${col} AS b FROM employees WHERE id = ?`).get(c.employee_id) || {}).b;
  db.transaction(() => {
    db.prepare("UPDATE leave_credits SET voided = 1, voided_by = ?, voided_at = datetime('now') WHERE id = ?").run(req.session.user.username || '', c.id);
    db.prepare(`UPDATE employees SET ${col} = MAX(0, ROUND(COALESCE(${col}, 0) - ?, 2)) WHERE id = ?`).run(c.days, c.employee_id);
  })();
  const voidAfter = (db.prepare(`SELECT ${col} AS b FROM employees WHERE id = ?`).get(c.employee_id) || {}).b;
  audit.event({ category: 'leave', action: 'Leave balance changed', employeeId: c.employee_id, summary: c.type + ' −' + c.days + ' (' + voidBefore + ' → ' + voidAfter + ') — credit #' + c.id + ' voided',
                details: { balance: c.type, before: voidBefore, after: voidAfter, days: c.days, creditId: c.id } });
  res.json({ success: true });
});

app.post('/api/leave', requireAdminOrHrIntern, (req, res) => {
  const l = req.body;
  const halfDay = l.halfDay ? 1 : 0;
  const status = l.status || 'Pending';
  const r = db.prepare('INSERT INTO leave_records (employee_id, type, from_date, to_date, days, reason, status, pay, half_day) VALUES (?,?,?,?,?,?,?,?,?)').run(l.empId, l.type, l.from, l.to, +l.days||0, l.reason||'', status, l.pay||'With Pay', halfDay);
  // A leave filed here as Pending holds no days; one filed straight as Approved deducts now (leaveHoldsBalance). Later status changes
  // are handled in PUT /api/leave/:id, so nothing is ever deducted twice.
  if (l.pay === 'With Pay' && leaveHoldsBalance(status)) {
    adjustEmployeeLeaveBalance(l.empId, l.type, +l.days||0, -1, 'leave filed by admin/HR');
  }
  audit.note({ employeeId: l.empId, summary: 'Leave #' + r.lastInsertRowid + ' filed: ' + l.type + ', ' + l.from + ' to ' + l.to + ', ' + (+l.days||0) + ' day(s), ' + (l.pay || '') + ', ' + status, details: { leaveId: r.lastInsertRowid } });
  res.json({ success: true, id: r.lastInsertRowid });
});

// Single source of truth for leave-balance changes. A leave record "holds" a
// deduction ONLY while it is Approved (see leaveHoldsBalance): filing a leave
// deducts nothing, approving it deducts once, and denying/editing/deleting an
// approved one gives the days back. delta: -1 to deduct, +1 to restore.
function adjustEmployeeLeaveBalance(employeeId, type, days, delta, why) {
  if (!days) return;
  const isVL = type && (type.includes('VL') || type.includes('Vacation'));
  const isSL = type && (type.includes('SL') || type.includes('Sick'));
  if (!isVL && !isSL) return; // other leave types don't draw against VL/SL
  const col = isVL ? 'vl_bal' : 'sl_bal';
  const before = (db.prepare(`SELECT ${col} AS b FROM employees WHERE id=?`).get(employeeId) || {}).b;
  db.prepare(`UPDATE employees SET ${col}=MAX(0,ROUND(COALESCE(${col},0)+?,2)) WHERE id=?`).run(delta * days, employeeId);
  const after = (db.prepare(`SELECT ${col} AS b FROM employees WHERE id=?`).get(employeeId) || {}).b;
  // A balance never goes below zero. If an approval needed more days than were left, say so in the log rather than hide it.
  const short = delta < 0 ? Math.round((days - ((before || 0) - (after || 0))) * 100) / 100 : 0;
  // Every movement of a leave balance is recorded: who, which leave, the balance before and after, and why.
  audit.event({ category: 'leave', action: 'Leave balance changed', employeeId,
    summary: (isVL ? 'VL' : 'SL') + ' ' + before + ' → ' + after + ' (' + (why || (delta < 0 ? 'days deducted' : 'days returned')) + ': ' + days + ' day' + (days == 1 ? '' : 's') + ')' + (short > 0.005 ? ' — BALANCE WAS SHORT by ' + short + ' day(s)' : ''),
    details: { balance: isVL ? 'VL' : 'SL', before, after, days, change: Math.round(delta * days * 100) / 100, why: why || null, shortfall: short > 0.005 ? short : undefined } });
}
// Whether a given status currently "holds" a deduction against the balance.
// LEAVE POLICY: days come off the balance only when a leave is APPROVED. A Pending leave holds nothing; a Denied one holds nothing.
// If an Approved leave is later denied, edited or deleted, its days are given back. Every route that changes a leave's status (supervisor
// portal, admin Leave Tracker, management) uses this one rule, and the balance only moves when a leave goes between holding and not holding.
function leaveHoldsBalance(status) { return status === 'Approved'; }

app.put('/api/leave/:id', requireAdminOrManagement, (req, res) => {
  const rec = db.prepare('SELECT * FROM leave_records WHERE id=?').get(req.params.id);
  if (!rec) return res.json({ success: false, error: 'Not found' });
  // Supervisor check skipped for admin and management
  if (req.session.user.role === 'supervisor') {
    const isSub = db.prepare('SELECT id FROM supervisor_subordinates WHERE supervisor_user_id=? AND employee_id=?').get(req.session.user.id, rec.employee_id);
    if (!isSub) return res.status(403).json({ success: false, error: 'Not your subordinate' });
  }
  // Accept either a full edit (admin.html's "File Leave" edit form sends type/from/to/
  // days/reason/pay/halfDay) or a narrow approve/deny call (just { status }) — any field
  // not present in the request body keeps its existing value instead of being wiped out.
  const b = req.body;
  const status   = b.status   !== undefined ? b.status        : rec.status;
  const type     = b.type     !== undefined ? b.type          : rec.type;
  const fromDate = b.from     !== undefined ? b.from          : rec.from_date;
  const toDate   = b.to       !== undefined ? b.to            : rec.to_date;
  const days     = b.days     !== undefined ? +b.days         : rec.days;
  const reason   = b.reason   !== undefined ? b.reason        : rec.reason;
  const pay      = b.pay      !== undefined ? b.pay           : rec.pay;
  const halfDay  = b.halfDay  !== undefined ? (b.halfDay?1:0) : rec.half_day;
  db.prepare('UPDATE leave_records SET status=?, type=?, from_date=?, to_date=?, days=?, reason=?, pay=?, half_day=? WHERE id=?')
    .run(status, type, fromDate, toDate, days, reason, pay, halfDay, req.params.id);
  // Restore what the OLD record was holding (if any), then deduct what the
  // NEW record should hold (if any). This single pattern correctly handles
  // every case: Pending->Approved (both hold, restore+deduct nets to zero
  // net change since type/days are usually unchanged), Approved->Denied
  // (was holding, now isn't -> net restore), and edits to days/type on a
  // leave that stays in a holding status (restore old amount, deduct new
  // amount -> net adjustment by the difference).
  const changedFields = [];
  if (rec.status !== status) changedFields.push('status ' + rec.status + ' → ' + status);
  if (rec.type !== type) changedFields.push('type ' + rec.type + ' → ' + type);
  if (+rec.days !== +days) changedFields.push('days ' + rec.days + ' → ' + days);
  if (rec.pay !== pay) changedFields.push('pay ' + rec.pay + ' → ' + pay);
  if (rec.from_date !== fromDate || rec.to_date !== toDate) changedFields.push('dates ' + rec.from_date + '–' + rec.to_date + ' → ' + fromDate + '–' + toDate);
  audit.note({ employeeId: rec.employee_id, summary: 'Leave #' + rec.id + ': ' + (changedFields.join('; ') || 'no change'), details: { leaveId: rec.id, changes: changedFields } });
  if (rec.pay === 'With Pay' && leaveHoldsBalance(rec.status)) {
    adjustEmployeeLeaveBalance(rec.employee_id, rec.type, rec.days, 1, 'leave #' + rec.id + ' edited — previous days returned');
  }
  if (pay === 'With Pay' && leaveHoldsBalance(status)) {
    adjustEmployeeLeaveBalance(rec.employee_id, type, days, -1, 'leave #' + rec.id + ' ' + (rec.status === status ? 'edited' : status.toLowerCase()) + ' — days deducted');
  }
  res.json({ success: true });
});

app.delete('/api/leave/:id', requireAdmin, (req, res) => {
  const rec = db.prepare('SELECT * FROM leave_records WHERE id=?').get(req.params.id);
  db.prepare('DELETE FROM leave_records WHERE id=?').run(req.params.id);
  // Give back whatever this record was holding, if anything.
  if (rec) audit.note({ employeeId: rec.employee_id, summary: 'Leave #' + rec.id + ' deleted (' + rec.type + ', ' + rec.days + ' day(s), ' + rec.pay + ', was ' + rec.status + ')', details: { leaveId: rec.id, was: { status: rec.status, type: rec.type, days: rec.days, pay: rec.pay, from: rec.from_date, to: rec.to_date } } });
  if (rec && rec.pay === 'With Pay' && leaveHoldsBalance(rec.status)) {
    adjustEmployeeLeaveBalance(rec.employee_id, rec.type, rec.days, 1, 'leave #' + rec.id + ' deleted — days returned');
  }
  res.json({ success: true });
});

// ─── PERFORMANCE ──────────────────────────────────────────────────────────────
app.get('/api/performance', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT p.*, e.name as emp_name FROM perf_records p JOIN employees e ON p.employee_id=e.id ORDER BY p.created_at DESC').all();
  res.json(rows.map(r => ({ id: r.id, empId: r.employee_id, empName: r.emp_name, period: r.period, evaluator: r.evaluator, jobScore: r.job_score, attScore: r.att_score, teamScore: r.team_score, initScore: r.init_score, overall: r.overall, remarks: r.remarks })));
});

app.post('/api/performance', requireAdmin, (req, res) => {
  const p = req.body;
  const r = db.prepare('INSERT INTO perf_records (employee_id, period, evaluator, job_score, att_score, team_score, init_score, overall, remarks) VALUES (?,?,?,?,?,?,?,?,?)').run(p.empId, p.period, p.evaluator, p.jobScore, p.attScore, p.teamScore, p.initScore, p.overall, p.remarks||'');
  res.json({ success: true, id: r.lastInsertRowid });
});

app.delete('/api/performance/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM perf_records WHERE id=?').run(req.params.id);
  res.json({ success: true });
});

// ─── DISCIPLINARY ─────────────────────────────────────────────────────────────
app.get('/api/disciplinary', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT d.*, e.name as emp_name FROM disc_records d JOIN employees e ON d.employee_id=e.id ORDER BY d.created_at DESC').all();
  res.json(rows.map(r => ({ id: r.id, empId: r.employee_id, empName: r.emp_name, date: r.incident_date, type: r.type, level: r.level, sanction: r.sanction, status: r.status, details: r.details, createdAt: r.created_at })));
});

// Employee self-service: view own disciplinary records
app.get('/api/disciplinary/mine', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json([]);
  const rows = db.prepare('SELECT d.*, e.name as emp_name FROM disc_records d JOIN employees e ON d.employee_id=e.id WHERE d.employee_id=? ORDER BY d.created_at DESC').all(empId);
  res.json(rows.map(r => ({ id: r.id, empId: r.employee_id, empName: r.emp_name, date: r.incident_date, type: r.type, level: r.level, sanction: r.sanction, status: r.status, details: r.details, createdAt: r.created_at })));
});

// Supervisor: view disciplinary records for their own team (monitoring only)
app.get('/api/disciplinary/team', requireAdminOrSupervisor, (req, res) => {
  let empIds;
  if (isAdminRole(req.session.user.role)) {
    empIds = db.prepare('SELECT id FROM employees WHERE active=1').all().map(e => e.id);
  } else {
    empIds = db.prepare('SELECT employee_id FROM supervisor_subordinates WHERE supervisor_user_id=?').all(req.session.user.id).map(r => r.employee_id);
  }
  if (!empIds.length) return res.json([]);
  const placeholders = empIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT d.*, e.name as emp_name FROM disc_records d JOIN employees e ON d.employee_id=e.id
    WHERE d.employee_id IN (${placeholders}) ORDER BY d.created_at DESC
  `).all(...empIds);
  res.json(rows.map(r => ({ id: r.id, empId: r.employee_id, empName: r.emp_name, date: r.incident_date, type: r.type, level: r.level, sanction: r.sanction, status: r.status, details: r.details, createdAt: r.created_at })));
});

app.post('/api/disciplinary', requireAdmin, (req, res) => {
  const d = req.body;
  const r = db.prepare('INSERT INTO disc_records (employee_id, incident_date, type, level, sanction, status, details) VALUES (?,?,?,?,?,?,?)').run(d.empId, d.date, d.type, d.level, d.sanction, d.status||'Open', d.details||'');
  res.json({ success: true, id: r.lastInsertRowid });
});

app.put('/api/disciplinary/:id', requireAdmin, (req, res) => {
  db.prepare('UPDATE disc_records SET status=? WHERE id=?').run(req.body.status, req.params.id);
  res.json({ success: true });
});

app.delete('/api/disciplinary/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM disc_records WHERE id=?').run(req.params.id);
  res.json({ success: true });
});

// ─── EVR (Employee Violation Report) SUBMISSIONS ────────────────────────────
// Filed by supervisors against their own subordinates only — a raw submission
// (date + two required attachments) for HR/Admin to review, not a finished
// disciplinary record. Admin can turn a reviewed EVR into an actual
// disc_records entry separately; this just captures the initial filing.
function mapEvr(r){
  return {
    id: r.id, empId: r.employee_id, empName: r.emp_name, filedBy: r.filed_by_name,
    date: r.incident_date, status: r.status, createdAt: r.created_at,
    evrForm: { filename: r.evr_form_filename, originalName: r.evr_form_original_name },
    supportingDoc: { filename: r.supporting_doc_filename, originalName: r.supporting_doc_original_name }
  };
}
app.get('/api/evr-submissions', requireAdminOrSupervisor, (req, res) => {
  let rows;
  if (isAdminRole(req.session.user.role)) {
    rows = db.prepare(`
      SELECT ev.*, e.name as emp_name, u.username as filed_by_name
      FROM evr_submissions ev
      JOIN employees e ON ev.employee_id = e.id
      JOIN users u ON ev.filed_by_user_id = u.id
      ORDER BY ev.created_at DESC
    `).all();
  } else {
    rows = db.prepare(`
      SELECT ev.*, e.name as emp_name, u.username as filed_by_name
      FROM evr_submissions ev
      JOIN employees e ON ev.employee_id = e.id
      JOIN users u ON ev.filed_by_user_id = u.id
      WHERE ev.filed_by_user_id = ?
      ORDER BY ev.created_at DESC
    `).all(req.session.user.id);
  }
  res.json(rows.map(mapEvr));
});
app.post('/api/evr-submissions', requireAdminOrSupervisor, upload.fields([
  { name: 'evrForm', maxCount: 1 },
  { name: 'supportingDoc', maxCount: 1 }
]), (req, res) => {
  const { employee_id, incident_date } = req.body;
  if (!employee_id || !incident_date) return res.status(400).json({ success: false, error: 'Employee and date are required.' });
  const evrFile = req.files && req.files.evrForm && req.files.evrForm[0];
  const suppFile = req.files && req.files.supportingDoc && req.files.supportingDoc[0];
  if (!evrFile || !suppFile) return res.status(400).json({ success: false, error: 'Both the EVR Form and Supporting Documents attachments are required.' });
  // Supervisors may only file against their own subordinates — checked here,
  // not just hidden in the dropdown, since the dropdown alone doesn't stop a
  // direct API request.
  if (req.session.user.role === 'supervisor') {
    const isSub = db.prepare('SELECT id FROM supervisor_subordinates WHERE supervisor_user_id=? AND employee_id=?').get(req.session.user.id, employee_id);
    if (!isSub) return res.status(403).json({ success: false, error: 'You can only file an EVR against your own team members.' });
  }
  const r = db.prepare(`INSERT INTO evr_submissions
    (employee_id, filed_by_user_id, incident_date, evr_form_filename, evr_form_original_name, supporting_doc_filename, supporting_doc_original_name)
    VALUES (?,?,?,?,?,?,?)`).run(
    employee_id, req.session.user.id, incident_date,
    evrFile.filename, evrFile.originalname,
    suppFile.filename, suppFile.originalname
  );
  res.json({ success: true, id: r.lastInsertRowid });
});
app.put('/api/evr-submissions/:id', requireAdmin, (req, res) => {
  db.prepare('UPDATE evr_submissions SET status=? WHERE id=?').run(req.body.status, req.params.id);
  res.json({ success: true });
});
app.delete('/api/evr-submissions/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM evr_submissions WHERE id=?').run(req.params.id);
  res.json({ success: true });
});

// ─── 13TH MONTH PAY TRACKER ───────────────────────────────────────────────────────
// Mirrors the "13th Month Tracker (Bi-Monthly)" workbook: one tracker per year, one row per
// employee, one column per payroll date. HRIS supplies ONLY each employee's name, position and
// status (active / resigned) — they are read live, so a resignation or rename shows up here
// automatically. Every AMOUNT is typed in or imported on this page and is never taken from
// payroll, salary or attendance data. The 13th month itself (total basic pay ÷ 12) is
// calculated by the page and never stored.
// All routes require a full admin; a read-only admin can read but not change (see requireAdmin).
db.exec(`
  CREATE TABLE IF NOT EXISTS thirteenth_trackers (
    year INTEGER PRIMARY KEY,
    columns_json TEXT NOT NULL DEFAULT '[]',
    next_col INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS thirteenth_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    year INTEGER NOT NULL,
    employee_id INTEGER NOT NULL,
    name TEXT,
    position TEXT,
    status TEXT,
    amounts_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(year, employee_id)
  );
`);
// Remembers when a 13th month payslip was emailed to the employee (added later, so migrate safely).
for (const col of ['sent_at TEXT', 'sent_to TEXT', 'summary_sent_at TEXT', 'summary_sent_to TEXT']) {
  try { db.exec('ALTER TABLE thirteenth_rows ADD COLUMN ' + col); } catch (e) { /* already there */ }
}
const TM_MAX_COLUMNS = 60;
function tmYear(v) { const y = parseInt(v, 10); return Number.isInteger(y) && y >= 2000 && y <= 2100 ? y : null; }
function tmJson(s, fallback) { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : fallback; } catch (e) { return fallback; } }
// '', null → null (clears the cell) · "8,113.64" / "₱8113.64" → 8113.64 · anything else → NaN (rejected)
function tmAmount(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[₱,\s]/g, ''));
  if (!Number.isFinite(n) || Math.abs(n) > 1e9) return NaN;
  return Math.round(n * 100) / 100;
}
function tmLabelFor(date) {
  const d = new Date(date + 'T00:00:00Z');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
// Validates a list of payroll-date columns. Existing ids are kept (so amounts stay attached);
// new ones get fresh ids. Throws an Error with a user-facing message.
function tmCleanColumns(list, existing, nextCol) {
  if (!Array.isArray(list)) throw new Error('Payroll dates must be a list.');
  if (list.length > TM_MAX_COLUMNS) throw new Error('A tracker can have at most ' + TM_MAX_COLUMNS + ' payroll dates.');
  const known = new Set((existing || []).map(c => c.id));
  const seen = new Set(); const out = [];
  for (const c of list) {
    const date = c && c.date ? String(c.date).trim() : '';
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date + 'T00:00:00Z')))) throw new Error('"' + date + '" is not a valid date.');
    let label = c && c.label ? String(c.label).trim().slice(0, 40) : '';
    if (!date && !label) throw new Error('Every payroll date needs a date or a label.');
    if (!label) label = tmLabelFor(date);
    let id = c && c.id && known.has(c.id) && !seen.has(c.id) ? c.id : null;
    if (!id) id = 'c' + (nextCol++);
    seen.add(id); out.push({ id, date, label });
  }
  return { columns: out, nextCol };
}
function tmLoadTracker(year) {
  const t = db.prepare('SELECT * FROM thirteenth_trackers WHERE year = ?').get(year);
  if (!t) return null;
  const emps = new Map(db.prepare('SELECT id, name, pos, active FROM employees').all().map(e => [e.id, e]));
  const rows = db.prepare('SELECT * FROM thirteenth_rows WHERE year = ?').all(year).map(r => {
    const e = emps.get(r.employee_id);
    return {
      id: r.id, employee_id: r.employee_id,
      name: e ? e.name : (r.name || ''), position: e ? (e.pos || '') : (r.position || ''),
      status: e ? (e.active === 0 ? 'RESIGNED' : 'ACTIVE') : (r.status || 'RESIGNED'),
      inHris: !!e, amounts: tmJson(r.amounts_json, {}), sent_at: r.sent_at || null, sent_to: r.sent_to || null, summary_sent_at: r.summary_sent_at || null, summary_sent_to: r.summary_sent_to || null
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { year, exists: true, columns: tmJson(t.columns_json, []), rows };
}
function tmAddEmployees(year, ids) {
  const get = db.prepare('SELECT id, name, pos, active FROM employees WHERE id = ?');
  const ins = db.prepare('INSERT OR IGNORE INTO thirteenth_rows (year, employee_id, name, position, status) VALUES (?,?,?,?,?)');
  let added = 0; const skipped = [];
  for (const raw of ids) {
    const e = get.get(+raw);
    if (!e) { skipped.push(raw); continue; }
    if (ins.run(year, e.id, e.name, e.pos || '', e.active === 0 ? 'RESIGNED' : 'ACTIVE').changes) added++;
  }
  return { added, skipped };
}
function tmApplyAmounts(row, columnIds, changes) {
  const amounts = tmJson(row.amounts_json, {});
  for (const [col, val] of Object.entries(changes || {})) {
    if (!columnIds.has(col)) throw new Error('Unknown payroll date column.');
    const n = tmAmount(val);
    if (Number.isNaN(n)) throw new Error('"' + val + '" is not a valid amount.');
    if (n === null) delete amounts[col]; else amounts[col] = n;
  }
  return amounts;
}

// HRIS employee DETAILS only — name, position, status and whether they are in payroll — for
// EVERYONE, including resigned employees (which /api/employees leaves out). Used to pick employees
// for the tracker, to match names when importing, and (email only) to send the 13th month payslip.
// Also carries what the 13th month payslip prints from the employee record: email, bank account and the semi-monthly basic pay
// (admin only — the same admin who sends the payslips). No contributions, TIN, address or other personal fields.
app.get('/api/thirteenth/employees', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT id, name, pos, active, include_in_payroll, email, bank, smb FROM employees ORDER BY name').all().map(e => ({
    id: e.id, name: e.name, position: e.pos || '', status: e.active === 0 ? 'RESIGNED' : 'ACTIVE', inPayroll: e.include_in_payroll !== 0,
    email: String(e.email || '').trim(), bank: String(e.bank || '').trim(), smb: +e.smb || 0
  })));
});
app.get('/api/thirteenth/years', requireAdmin, (req, res) => {
  res.json(db.prepare(`SELECT t.year AS year, (SELECT COUNT(*) FROM thirteenth_rows r WHERE r.year = t.year) AS rows
                       FROM thirteenth_trackers t ORDER BY t.year DESC`).all());
});
app.get('/api/thirteenth/:year', requireAdmin, (req, res) => {
  const year = tmYear(req.params.year);
  if (!year) return res.status(400).json({ success: false, error: 'Invalid year.' });
  res.json(tmLoadTracker(year) || { year, exists: false, columns: [], rows: [] });
});
// Create a year's tracker, optionally with payroll dates and the HRIS employees to list.
app.post('/api/thirteenth/:year', requireAdmin, (req, res) => {
  const year = tmYear(req.params.year);
  if (!year) return res.status(400).json({ success: false, error: 'Invalid year.' });
  if (db.prepare('SELECT 1 FROM thirteenth_trackers WHERE year = ?').get(year)) {
    return res.status(409).json({ success: false, error: 'A ' + year + ' tracker already exists.' });
  }
  const include = (req.body && req.body.include) || 'none';          // none | active | all
  try {
    const cols = tmCleanColumns((req.body && req.body.columns) || [], [], 1);
    db.transaction(() => {
      db.prepare('INSERT INTO thirteenth_trackers (year, columns_json, next_col) VALUES (?,?,?)').run(year, JSON.stringify(cols.columns), cols.nextCol);
      if (include !== 'none') {
        const ids = db.prepare(`SELECT id FROM employees WHERE COALESCE(include_in_payroll,1) <> 0
                                AND (? = 'all' OR COALESCE(active,1) <> 0)`).all(include).map(r => r.id);
        tmAddEmployees(year, ids);
      }
    })();
    res.json({ success: true, tracker: tmLoadTracker(year) });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});
app.delete('/api/thirteenth/:year', requireAdmin, (req, res) => {
  const year = tmYear(req.params.year);
  if (!year) return res.status(400).json({ success: false, error: 'Invalid year.' });
  db.transaction(() => {
    db.prepare('DELETE FROM thirteenth_rows WHERE year = ?').run(year);
    db.prepare('DELETE FROM thirteenth_trackers WHERE year = ?').run(year);
  })();
  res.json({ success: true });
});
// Replace the list of payroll dates. Columns keep their id (and amounts) when they are kept;
// columns left out of the list are removed along with the amounts typed in them.
app.put('/api/thirteenth/:year/columns', requireAdmin, (req, res) => {
  const year = tmYear(req.params.year);
  const t = year && db.prepare('SELECT * FROM thirteenth_trackers WHERE year = ?').get(year);
  if (!t) return res.status(404).json({ success: false, error: 'Tracker not found.' });
  try {
    const cols = tmCleanColumns(req.body && req.body.columns, tmJson(t.columns_json, []), t.next_col);
    const keep = new Set(cols.columns.map(c => c.id));
    db.transaction(() => {
      for (const r of db.prepare('SELECT id, amounts_json FROM thirteenth_rows WHERE year = ?').all(year)) {
        const amounts = tmJson(r.amounts_json, {}); let changed = false;
        for (const k of Object.keys(amounts)) if (!keep.has(k)) { delete amounts[k]; changed = true; }
        if (changed) db.prepare("UPDATE thirteenth_rows SET amounts_json = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(amounts), r.id);
      }
      db.prepare("UPDATE thirteenth_trackers SET columns_json = ?, next_col = ?, updated_at = datetime('now') WHERE year = ?").run(JSON.stringify(cols.columns), cols.nextCol, year);
    })();
    res.json({ success: true, columns: cols.columns });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});
// List employees from HRIS in this tracker (only their details are copied — never any amount).
app.post('/api/thirteenth/:year/employees', requireAdmin, (req, res) => {
  const year = tmYear(req.params.year);
  if (!year || !db.prepare('SELECT 1 FROM thirteenth_trackers WHERE year = ?').get(year)) return res.status(404).json({ success: false, error: 'Tracker not found.' });
  const ids = req.body && req.body.employee_ids;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ success: false, error: 'Choose at least one employee.' });
  const r = db.transaction(() => tmAddEmployees(year, ids))();
  res.json({ success: true, added: r.added, skipped: r.skipped });
});
// Bulk set amounts (used by Excel import). Rows are created for HRIS employees not yet listed.
app.put('/api/thirteenth/:year/bulk', requireAdmin, (req, res) => {
  const year = tmYear(req.params.year);
  const t = year && db.prepare('SELECT * FROM thirteenth_trackers WHERE year = ?').get(year);
  if (!t) return res.status(404).json({ success: false, error: 'Tracker not found.' });
  const rows = req.body && req.body.rows;
  if (!Array.isArray(rows)) return res.status(400).json({ success: false, error: 'Nothing to import.' });
  const columnIds = new Set(tmJson(t.columns_json, []).map(c => c.id));
  const replace = req.body.replace === true;   // make the row match the file exactly: amounts not in the file are cleared
  try {
    const out = db.transaction(() => {
      let updated = 0, created = 0; const skipped = [];
      for (const item of rows) {
        const empId = +(item && item.employee_id);
        let row = db.prepare('SELECT * FROM thirteenth_rows WHERE year = ? AND employee_id = ?').get(year, empId);
        if (!row) {
          if (!tmAddEmployees(year, [empId]).added) { skipped.push(empId); continue; }
          row = db.prepare('SELECT * FROM thirteenth_rows WHERE year = ? AND employee_id = ?').get(year, empId); created++;
        }
        const amounts = tmApplyAmounts(replace ? { ...row, amounts_json: '{}' } : row, columnIds, item.amounts);
        db.prepare("UPDATE thirteenth_rows SET amounts_json = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(amounts), row.id);
        updated++;
      }
      return { updated, created, skipped };
    })();
    res.json({ success: true, ...out });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }   // nothing is saved if any amount is invalid
});
app.put('/api/thirteenth/rows/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM thirteenth_rows WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ success: false, error: 'Row not found.' });
  const t = db.prepare('SELECT columns_json FROM thirteenth_trackers WHERE year = ?').get(row.year);
  try {
    const amounts = tmApplyAmounts(row, new Set(tmJson(t && t.columns_json, []).map(c => c.id)), req.body && req.body.amounts);
    db.prepare("UPDATE thirteenth_rows SET amounts_json = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(amounts), row.id);
    res.json({ success: true, amounts });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});
// Called by the page after it emails a 13th month payslip, so the list can show who has been sent one.
app.put('/api/thirteenth/rows/:id/sent', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT id FROM thirteenth_rows WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ success: false, error: 'Row not found.' });
  const to = String((req.body && req.body.to) || '').trim().slice(0, 200);
  db.prepare("UPDATE thirteenth_rows SET sent_at = datetime('now'), sent_to = ? WHERE id = ?").run(to, row.id);
  res.json({ success: true });
});
// Same for the per-employee SUMMARY email (separate from the payslip).
app.put('/api/thirteenth/rows/:id/summary-sent', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT id FROM thirteenth_rows WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ success: false, error: 'Row not found.' });
  const to = String((req.body && req.body.to) || '').trim().slice(0, 200);
  db.prepare("UPDATE thirteenth_rows SET summary_sent_at = datetime('now'), summary_sent_to = ? WHERE id = ?").run(to, row.id);
  res.json({ success: true });
});
app.delete('/api/thirteenth/rows/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM thirteenth_rows WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// ─── PAYSLIP HISTORY ─────────────────────────────────────────────────────────
app.get('/api/payslips', requireAdminOrManagement, (req, res) => {
  const rows = db.prepare('SELECT * FROM payslip_history ORDER BY sent_at DESC').all();
  res.json(rows.map(r => ({
    id: r.id, empId: r.employee_id, empName: JSON.parse(r.employee_snapshot||'{}').name || '', empPos: JSON.parse(r.employee_snapshot||'{}').pos || '',
    period: r.period, pdate: r.pdate, sentAt: r.sent_at, emailSentTo: r.email_sent_to,
    basicPay: r.basic_pay, totalEarnings: r.total_earnings, totalDeductions: r.total_deductions, netPay: r.net_pay,
    attendance: JSON.parse(r.attendance_snapshot||'{}'), employeeSnapshot: JSON.parse(r.employee_snapshot||'{}')
  })));
});

// Employee: view own payslips
app.get('/api/payslips/mine', requireAuth, (req, res) => {
  const empId = req.session.user.employee_id;
  if (!empId) return res.json([]);
  const rows = db.prepare('SELECT * FROM payslip_history WHERE employee_id=? ORDER BY sent_at DESC').all(empId);
  res.json(rows.map(r => ({
    id: r.id, empId: r.employee_id,
    period: r.period, pdate: r.pdate, sentAt: r.sent_at,
    basicPay: r.basic_pay, totalEarnings: r.total_earnings, totalDeductions: r.total_deductions, netPay: r.net_pay,
    attendance: JSON.parse(r.attendance_snapshot||'{}'), employeeSnapshot: JSON.parse(r.employee_snapshot||'{}')
  })));
});

app.post('/api/payslips', requireAdminOrManagement, (req, res) => {
  const h = req.body;
  db.prepare(`INSERT INTO payslip_history (employee_id, period, pdate, sent_at, email_sent_to, basic_pay, total_earnings, total_deductions, net_pay, attendance_snapshot, employee_snapshot)
    VALUES (?,?,?,datetime('now'),?,?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`).run(h.empId, h.period, h.pdate, h.emailSentTo, h.basicPay, h.totalEarnings, h.totalDeductions, h.netPay, JSON.stringify(h.attendance), JSON.stringify(h.employeeSnapshot));
  res.json({ success: true });
});

// ─── SETTINGS ─────────────────────────────────────────────────────────────────
app.get('/api/settings', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const obj = {};
  rows.forEach(r => obj[r.key] = r.value);
  res.json(obj);
});

app.post('/api/settings', requireAdmin, (req, res) => {
  const ins = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  const saveAll = db.transaction((data) => {
    for (const [k, v] of Object.entries(data)) ins.run(k, v);
  });
  saveAll(req.body);
  audit.note({ summary: 'Settings saved: ' + Object.keys(req.body || {}).slice(0, 12).join(', ') });   // names only — values (which can hold keys) are never logged
  res.json({ success: true });
});

// ─── FULL DATA EXPORT ─────────────────────────────────────────────────────────
app.get('/api/export', requireAdmin, (req, res) => {
  audit.event({ category: 'system', action: 'Full data export downloaded', summary: 'JSON backup export' });
  const data = {
    employees: db.prepare('SELECT * FROM employees').all().map(mapEmployee),
    attendance: (() => {
      const rows = db.prepare('SELECT * FROM attendance').all();
      const r = {};
      for (const a of rows) {
        if (!r[a.period]) r[a.period] = {};
        r[a.period][a.employee_id] = { days: a.days, ot: a.ot, otNd: a.ot_nd, restDay: a.rest_day, restDayHrs: a.rest_day_hrs || 0, rdotHrs: a.rdot_hrs || 0, rdotAmt: a.rdot_amt || 0, lateHrs: a.late_hrs || 0, holidayHrs: a.holiday_hrs || 0, dm: a.dm, wht: a.wht, holiday: a.holiday, leave: a.leave_pay, commission: a.commission, otherAdd: a.other_add, otherDed: a.other_ded, late: a.late, periodDays: a.period_days || 13 };
      }
      return r;
    })(),
    leaveRecords: db.prepare('SELECT * FROM leave_records').all(),
    perfRecords: db.prepare('SELECT * FROM perf_records').all(),
    discRecords: db.prepare('SELECT * FROM disc_records').all(),
    payslipHistory: db.prepare('SELECT * FROM payslip_history').all(),
    settings: (() => { const r = {}; db.prepare('SELECT * FROM settings').all().forEach(s => r[s.key] = s.value); return r; })()
  };
  res.setHeader('Content-Disposition', `attachment; filename=HMB_HRIS_Backup_${new Date().toISOString().slice(0,10)}.json`);
  res.json(data);
});


// ─── PAYSLIP APPROVALS ────────────────────────────────────────────────────────
// GET all approvals — both admin and management can read
app.get('/api/payslip-approvals', requireAdminOrManagement, (req, res) => {
  const rows = db.prepare('SELECT period, approved_at FROM payslip_approvals').all();
  const result = {};
  rows.forEach(r => result[r.period] = true);
  res.json(result);
});

// POST approve a period — management (or admin) approves
app.post('/api/payslip-approvals', requireAdminOrManagement, (req, res) => {
  const { period } = req.body;
  if (!period) return res.status(400).json({ error: 'period required' });
  db.prepare(`INSERT INTO payslip_approvals (period, approved_by, approved_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(period) DO UPDATE SET approved_by=excluded.approved_by, approved_at=excluded.approved_at`)
    .run(period, req.session.user.id);
  res.json({ success: true });
});

// DELETE revoke approval — admin only
app.delete('/api/payslip-approvals/:period', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM payslip_approvals WHERE period=?').run(req.params.period);
  res.json({ success: true });
});

// ─── SHIFT ROUTES ─────────────────────────────────────────────────────────────
// GET all shifts
app.get('/api/shifts', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM shifts ORDER BY name').all();
  res.json(rows);
});

// POST create shift
app.post('/api/shifts', requireAdmin, (req, res) => {
  const { name, start_time, end_time } = req.body;
  if (!name || !start_time || !end_time) return res.status(400).json({ error: 'name, start_time, end_time required' });
  if (db.prepare('SELECT id FROM shifts WHERE lower(name)=lower(?)').get(name)) {
    return res.status(400).json({ error: 'A shift with this name already exists.' });
  }
  const info = db.prepare('INSERT INTO shifts (name, start_time, end_time) VALUES (?, ?, ?)').run(name, start_time, end_time);
  const shift = db.prepare('SELECT * FROM shifts WHERE id=?').get(info.lastInsertRowid);
  res.json(shift);
});

// PUT update shift
app.put('/api/shifts/:id', requireAdmin, (req, res) => {
  const { name, start_time, end_time } = req.body;
  db.prepare('UPDATE shifts SET name=?, start_time=?, end_time=? WHERE id=?').run(name, start_time, end_time, req.params.id);
  res.json({ success: true });
});

// DELETE shift — also unassigns employees
app.delete('/api/shifts/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  // Remove shiftId from any employees using this shift
  db.prepare("UPDATE employees SET shift_id=NULL WHERE shift_id=?").run(id);
  db.prepare('DELETE FROM shifts WHERE id=?').run(id);
  res.json({ success: true });
});

// ─── LIVE ATTENDANCE SNAPSHOT (supervisor/admin) ─────────────────────────────
// Returns today's punch status for all subordinates (or all employees for admin)
app.get('/api/timelogs/live', requireAdminOrSupervisor, (req, res) => {
  const today = todayPH();
  let empIds;
  if (isAdminRole(req.session.user.role)) {
    empIds = db.prepare('SELECT id FROM employees WHERE active=1').all().map(e => e.id);
  } else {
    empIds = db.prepare(
      'SELECT employee_id FROM supervisor_subordinates WHERE supervisor_user_id=?'
    ).all(req.session.user.id).map(r => r.employee_id);
  }
  if (!empIds.length) return res.json([]);
  const placeholders = empIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT t.*, e.name as emp_name, e.pos as emp_pos, e.dept as emp_dept
    FROM time_logs t
    JOIN employees e ON t.employee_id = e.id
    WHERE t.employee_id IN (${placeholders}) AND t.log_date = ?
    ORDER BY e.name ASC
  `).all(...empIds, today);
  // Also include employees with no punch today (so supervisor sees "not yet in")
  const punchedIds = new Set(rows.map(r => r.employee_id));
  const allEmps = db.prepare(
    `SELECT id, name, pos, dept FROM employees WHERE id IN (${placeholders}) AND active=1`
  ).all(...empIds);
  const result = allEmps.map(e => {
    const row = rows.find(r => r.employee_id === e.id);
    return {
      employeeId:      e.id,
      empName:         e.name,
      empPos:          e.pos || '',
      empDept:         e.dept || '',
      timeIn:          row ? row.time_in          || null : null,
      lunchOut:        row ? row.lunch_out         || null : null,
      lunchIn:         row ? row.lunch_in          || null : null,
      meriendaOut:     row ? row.merienda_out      || null : null,
      meriendaIn:      row ? row.merienda_in       || null : null,
      timeOut:         row ? row.time_out          || null : null,
      logDate:         today,
      // GPS per punch
      timeInLat:       row ? row.lat               || null : null,
      timeInLng:       row ? row.lng               || null : null,
      lunchOutLat:     row ? row.lunch_out_lat     || null : null,
      lunchOutLng:     row ? row.lunch_out_lng     || null : null,
      lunchInLat:      row ? row.lunch_in_lat      || null : null,
      lunchInLng:      row ? row.lunch_in_lng      || null : null,
      meriendaOutLat:  row ? row.merienda_out_lat  || null : null,
      meriendaOutLng:  row ? row.merienda_out_lng  || null : null,
      meriendaInLat:   row ? row.merienda_in_lat   || null : null,
      meriendaInLng:   row ? row.merienda_in_lng   || null : null,
      timeOutLat:      row ? row.timeout_lat       || null : null,
      timeOutLng:      row ? row.timeout_lng       || null : null,
    };
  });
  res.json(result);
});

// ─── FILE UPLOAD SETUP ────────────────────────────────────────────────────────
// (moved to the top of the file — see right after the initial requires —
// since routes earlier in the file, like EVR submissions, also need `upload`
// before this point used to declare it)

// ─── ANNOUNCEMENTS ROUTES ─────────────────────────────────────────────────────

// GET all announcements (with employee name + attachments)
app.get('/api/announcements', requireAuth, (req, res) => {
  const isAdmin = isAdminRole(req.session.user.role);
  const rows = db.prepare(`
    SELECT a.*, e.name AS employee_name, u.username AS created_by_name
    FROM announcements a
    LEFT JOIN employees e ON a.target_employee_id = e.id
    LEFT JOIN users u ON a.created_by = u.id
    ${isAdmin ? '' : 'WHERE a.hidden_from_employees = 0'}
    ORDER BY a.pinned DESC, a.created_at DESC
  `).all();
  const atts = db.prepare('SELECT * FROM announcement_attachments').all();
  const result = rows.map(r => ({
    ...r,
    attachments: atts.filter(a => a.announcement_id === r.id)
  }));
  res.json(result);
});

// POST create announcement (with optional file attachments)
app.post('/api/announcements', requireAdminOrHrIntern, upload.array('attachments', 10), (req, res) => {
  const { type, title, body, target_employee_id, month, year, pinned } = req.body;
  if (!title) return res.status(400).json({ error: 'Title required' });
  const ins = db.prepare(`
    INSERT INTO announcements (type, title, body, target_employee_id, month, year, pinned, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = ins.run(
    type || 'general', title, body || null,
    target_employee_id ? +target_employee_id : null,
    month ? +month : null, year ? +year : null,
    pinned ? 1 : 0,
    req.session.user.id
  );
  const annId = info.lastInsertRowid;
  if (req.files && req.files.length) {
    const insAtt = db.prepare('INSERT INTO announcement_attachments (announcement_id, filename, original_name, mimetype, size) VALUES (?,?,?,?,?)');
    req.files.forEach(f => insAtt.run(annId, f.filename, f.originalname, f.mimetype, f.size));
  }
  const row = db.prepare(`
    SELECT a.*, e.name AS employee_name FROM announcements a
    LEFT JOIN employees e ON a.target_employee_id = e.id WHERE a.id=?`).get(annId);
  const atts = db.prepare('SELECT * FROM announcement_attachments WHERE announcement_id=?').all(annId);
  res.json({ ...row, attachments: atts });
});

// PUT update announcement
app.put('/api/announcements/:id', requireAdmin, upload.array('attachments', 10), (req, res) => {
  const id = +req.params.id;
  const { type, title, body, target_employee_id, month, year, pinned } = req.body;
  db.prepare(`UPDATE announcements SET type=?,title=?,body=?,target_employee_id=?,month=?,year=?,pinned=? WHERE id=?`)
    .run(type||'general', title, body||null,
      target_employee_id ? +target_employee_id : null,
      month ? +month : null, year ? +year : null,
      pinned ? 1 : 0, id);
  if (req.files && req.files.length) {
    const insAtt = db.prepare('INSERT INTO announcement_attachments (announcement_id, filename, original_name, mimetype, size) VALUES (?,?,?,?,?)');
    req.files.forEach(f => insAtt.run(id, f.filename, f.originalname, f.mimetype, f.size));
  }
  const row = db.prepare(`
    SELECT a.*, e.name AS employee_name FROM announcements a
    LEFT JOIN employees e ON a.target_employee_id = e.id WHERE a.id=?`).get(id);
  const atts = db.prepare('SELECT * FROM announcement_attachments WHERE announcement_id=?').all(id);
  res.json({ ...row, attachments: atts });
});

// PATCH toggle announcement visibility to employees/supervisors (admin keeps seeing it either way)
app.patch('/api/announcements/:id/visibility', requireAdmin, (req, res) => {
  const id = +req.params.id;
  const { hidden } = req.body;
  const existing = db.prepare('SELECT id FROM announcements WHERE id=?').get(id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE announcements SET hidden_from_employees=? WHERE id=?').run(hidden ? 1 : 0, id);
  const row = db.prepare(`
    SELECT a.*, e.name AS employee_name FROM announcements a
    LEFT JOIN employees e ON a.target_employee_id = e.id WHERE a.id=?`).get(id);
  res.json(row);
});

// DELETE announcement
app.delete('/api/announcements/:id', requireAdmin, (req, res) => {
  const id = +req.params.id;
  // Delete physical files
  const atts = db.prepare('SELECT filename FROM announcement_attachments WHERE announcement_id=?').all(id);
  atts.forEach(a => {
    try { fs.unlinkSync(path.join(uploadsDir, a.filename)); } catch(e) {}
  });
  db.prepare('DELETE FROM announcements WHERE id=?').run(id);
  res.json({ ok: true });
});

// DELETE a single attachment
app.delete('/api/announcement-attachments/:id', requireAdmin, (req, res) => {
  const att = db.prepare('SELECT * FROM announcement_attachments WHERE id=?').get(+req.params.id);
  if (!att) return res.status(404).json({ error: 'Not found' });
  try { fs.unlinkSync(path.join(uploadsDir, att.filename)); } catch(e) {}
  db.prepare('DELETE FROM announcement_attachments WHERE id=?').run(att.id);
  res.json({ ok: true });
});

// ─── START SERVER ─────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`\n🚀 HMB HRIS Server running on http://localhost:${PORT}`);
  console.log(`🔌 WebSocket live sync enabled on ws://localhost:${PORT}`);
  console.log(`📁 Database: ${dbPath}`);
  console.log(`🏷️  Version: ${APP_VERSION}`);
  console.log(`💾 Backups: ${BACKUP_DIR}${process.env.HRIS_DISABLE_BACKUPS ? ' (scheduled backups OFF)' : ' — nightly after ' + String(BACKUP_HOUR).padStart(2, '0') + ':00'}`);
  audit.event({ category: 'system', action: 'Server started', summary: 'version ' + APP_VERSION + ' on port ' + PORT });
  if (defaultAdminPasswordInUse()) {
    console.warn('⚠️  The default admin password (admin123) is still in use. Change it from the admin screen: anyone who knows it can sign in as the administrator.');
    audit.event({ category: 'system', action: 'Security warning', result: 'failed', summary: 'The default admin password is still in use' });
  }
  console.log('');
});

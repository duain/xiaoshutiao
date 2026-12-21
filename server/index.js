'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cookieSession = require('cookie-session');
const multer = require('multer');
const XLSX = require('xlsx');
const {
  ROOT,
  DATA_DIR,
  openDb,
  publicSettings,
  setSetting,
  maskAccount,
  today,
  openState,
  normalizeContacts,
  ensureContacts,
  normalizeOpens,
  ensureOpens,
} = require('./db');

loadEnv(path.join(ROOT, '.env'));

const PORT = Number(process.env.PORT || 3780);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(24).toString('hex');
const PYTHON = process.env.PYTHON || 'python';
const PDF_SOURCE = process.env.PDF_SOURCE || path.join(DATA_DIR, 'source');

if (!ADMIN_PASSWORD) {
  console.error('缺少 ADMIN_PASSWORD，请先配置 .env');
  process.exit(1);
}

const db = openDb();
ensureContacts(db);
ensureOpens(db);
const app = express();
const upload = multer({
  dest: path.join(DATA_DIR, 'uploads'),
  limits: { fileSize: 30 * 1024 * 1024 },
});
const qrUpload = multer({
  dest: path.join(DATA_DIR, 'uploads'),
  limits: { fileSize: 512 * 1024 },
  fileFilter(_req, file, cb) {
    const ok = /image\/(png|jpeg|jpg|webp|gif|svg\+xml)/i.test(file.mimetype || '');
    cb(ok ? null : new Error('二维码只支持图片'), ok);
  },
});

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(
  cookieSession({
    name: 'xst_sess',
    secret: SESSION_SECRET,
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 12 * 60 * 60 * 1000,
  })
);

const queryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: '查询太频繁，请稍后再试' },
});

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function audit(action, detail) {
  db.prepare('INSERT INTO audit_logs(action, detail, created_at) VALUES (?, ?, ?)').run(
    action,
    typeof detail === 'string' ? detail : JSON.stringify(detail),
    nowIso()
  );
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.admin) return next();
  res.status(401).json({ ok: false, error: '请先登录管理端' });
}

function normalizeAccount(value) {
  return String(value || '')
    .trim()
    .replace(/^@/, '')
    .replace(/\s+/g, '');
}

function periodStats() {
  return db
    .prepare(
      `SELECT p.id, p.label, p.kind, p.description, p.source_file, p.updated_at,
              COUNT(r.id) AS records,
              SUM(CASE WHEN r.tracking != '' THEN 1 ELSE 0 END) AS shipped,
              SUM(CASE WHEN r.tracking = '' AND r.pending = 1 THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN r.tracking = '' AND r.pending = 0 THEN 1 ELSE 0 END) AS waiting,
              SUM(CASE WHEN r.account = '' THEN 1 ELSE 0 END) AS missing_account
       FROM periods p
       LEFT JOIN records r ON r.period_id = p.id
       GROUP BY p.id
       ORDER BY p.sort_order, p.id`
    )
    .all();
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: nowIso() });
});

app.get('/api/bootstrap', (_req, res) => {
  const settings = publicSettings(db);
  const opens = (settings.opens || []).map((item) => ({ ...item, state: openState(item) }));
  const periods = db.prepare('SELECT COUNT(*) AS n FROM periods').get().n;
  res.json({
    ok: true,
    settings: { ...settings, opens },
    periodCount: periods,
  });
});

app.post('/api/query', queryLimiter, (req, res) => {
  const account = normalizeAccount(req.body.account);
  if (!account) return res.status(400).json({ ok: false, error: '先填抖音号' });
  if (account.length > 64) return res.status(400).json({ ok: false, error: '抖音号太长' });

  const rows = db
    .prepare(
      `SELECT r.id, r.nickname, r.item, r.tracking, r.shipped_at, r.pending, r.note,
              p.id AS period_id, p.label, p.kind, p.description, p.sort_order
       FROM records r
       JOIN periods p ON p.id = r.period_id
       WHERE r.account = ?
       ORDER BY p.sort_order DESC, r.id ASC`
    )
    .all(account);

  if (!rows.length) {
    return res.json({ ok: true, found: false, account: maskAccount(account) });
  }

  const groups = [];
  const byPeriod = new Map();
  for (const row of rows) {
    if (!byPeriod.has(row.period_id)) {
      const group = {
        id: row.period_id,
        label: row.label,
        kind: row.kind,
        description: row.description,
        items: [],
      };
      byPeriod.set(row.period_id, group);
      groups.push(group);
    }
    byPeriod.get(row.period_id).items.push({
      nickname: row.nickname,
      item: row.item || '登记内容',
      tracking: row.tracking,
      shippedAt: row.shipped_at,
      pending: !!row.pending,
      note: row.note,
      status: row.tracking ? 'shipped' : row.pending ? 'pending' : 'waiting',
    });
  }

  const nicknames = [];
  for (const row of rows) {
    if (row.nickname && !nicknames.includes(row.nickname)) nicknames.push(row.nickname);
  }

  res.json({
    ok: true,
    found: true,
    account: maskAccount(account),
    nickname: nicknames[0] || '我的账号',
    nicknames,
    groups,
    settings: publicSettings(db),
  });
});

app.post('/api/register', queryLimiter, (_req, res) => {
  res.status(410).json({ ok: false, error: '登记请打开页面上的 WPS 表单，填完回来这里查进度' });
});

app.post('/api/admin/login', (req, res) => {
  const password = String(req.body.password || '');
  const a = crypto.createHash('sha256').update(password).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: '口令不对' });
  req.session.admin = true;
  audit('login', 'admin');
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  req.session = null;
  res.json({ ok: true });
});

app.get('/api/admin/me', (req, res) => {
  res.json({ ok: true, admin: !!(req.session && req.session.admin) });
});

app.get('/api/admin/overview', requireAdmin, (_req, res) => {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS records,
              COUNT(DISTINCT CASE WHEN account != '' THEN account END) AS accounts,
              SUM(CASE WHEN tracking != '' THEN 1 ELSE 0 END) AS shipped,
              SUM(CASE WHEN tracking = '' AND pending = 1 THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN tracking = '' AND pending = 0 THEN 1 ELSE 0 END) AS waiting,
              SUM(CASE WHEN account = '' THEN 1 ELSE 0 END) AS missing_account
       FROM records`
    )
    .get();
  const settings = publicSettings(db);
  const opens = (settings.opens || []).map((item) => ({ ...item, state: openState(item) }));
  res.json({
    ok: true,
    totals,
    periods: periodStats(),
    settings: { ...settings, opens },
  });
});

app.get('/api/admin/records', requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const periodId = Number(req.query.periodId || 0);
  const limit = Math.min(Number(req.query.limit || 50), 200);
  const offset = Math.max(Number(req.query.offset || 0), 0);
  const where = [];
  const params = [];
  if (periodId) {
    where.push('r.period_id = ?');
    params.push(periodId);
  }
  if (String(req.query.missing || '') === '1') where.push("r.account = ''");
  if (q) {
    where.push('(r.account LIKE ? OR r.nickname LIKE ? OR r.tracking LIKE ? OR r.item LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM records r ${clause}`).get(...params).n;
  const rows = db
    .prepare(
      `SELECT r.*, p.label
       FROM records r JOIN periods p ON p.id = r.period_id
       ${clause}
       ORDER BY r.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);
  res.json({ ok: true, total, rows });
});

app.post('/api/admin/records/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM records WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ ok: false, error: '记录不存在' });

  const account = req.body.account !== undefined ? normalizeAccount(req.body.account) : row.account;
  const tracking = req.body.tracking !== undefined ? String(req.body.tracking || '').trim().replace(/\s+/g, '') : row.tracking;
  if (account && (/[^\x20-\x7e]/.test(account) || account.includes('*') || account.length > 64)) {
    return res.status(400).json({ ok: false, error: '抖音号格式不对' });
  }
  if (tracking && tracking.length > 64) return res.status(400).json({ ok: false, error: '单号太长' });

  const pending = tracking ? 0 : row.pending;
  db.prepare('UPDATE records SET account = ?, tracking = ?, pending = ? WHERE id = ?').run(account, tracking, pending, id);
  setSetting(db, 'updatedAt', today());
  audit('record_update', { id, account: account ? 'set' : 'empty', tracking: tracking ? 'set' : 'empty' });
  res.json({ ok: true, row: db.prepare('SELECT r.*, p.label FROM records r JOIN periods p ON p.id = r.period_id WHERE r.id = ?').get(id) });
});

app.get('/api/admin/registrations', requireAdmin, (_req, res) => {
  const rows = db.prepare('SELECT * FROM registrations ORDER BY id DESC LIMIT 300').all();
  res.json({ ok: true, rows });
});

app.post('/api/admin/registrations/:id/status', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body.status || '');
  if (!['pending', 'accepted', 'rejected'].includes(status)) {
    return res.status(400).json({ ok: false, error: '状态不合法' });
  }
  db.prepare('UPDATE registrations SET status = ? WHERE id = ?').run(status, id);
  audit('registration_status', { id, status });
  res.json({ ok: true });
});

app.post('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  for (const key of ['siteName', 'siteSub', 'help', 'queryHint', 'updatedAt']) {
    if (typeof body[key] === 'string') setSetting(db, key, body[key]);
  }
  if (Array.isArray(body.contacts)) {
    const contacts = normalizeContacts(body.contacts);
    if (!contacts.length) return res.status(400).json({ ok: false, error: '客服主页需要名称、抖音号和抖音主页链接' });
    setSetting(db, 'contacts', contacts);
    setSetting(db, 'help', contacts.map((item) => item.name).join(' / '));
  }
  if (Array.isArray(body.opens)) {
    const opens = normalizeOpens(body.opens);
    if (!opens.length) return res.status(400).json({ ok: false, error: '至少保留一项登记窗口' });
    setSetting(db, 'opens', opens);
  }
  audit('settings', 'update');
  res.json({ ok: true, settings: publicSettings(db) });
});

app.post('/api/admin/qr', requireAdmin, (req, res) => {
  qrUpload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ ok: false, error: err.message || '二维码上传失败' });
    if (!req.file) return res.status(400).json({ ok: false, error: '请选择二维码图片' });
    const ext = path.extname(req.file.originalname || '').toLowerCase();
    const allowed = { '.png': true, '.jpg': true, '.jpeg': true, '.webp': true, '.gif': true, '.svg': true };
    if (!allowed[ext]) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ ok: false, error: '二维码只支持 png / jpg / webp / gif / svg' });
    }
    const dir = path.join(ROOT, 'public', 'images');
    fs.mkdirSync(dir, { recursive: true });
    const name = `qr-${Date.now()}${ext === '.jpeg' ? '.jpg' : ext}`;
    fs.renameSync(req.file.path, path.join(dir, name));
    audit('qr_upload', name);
    res.json({ ok: true, url: `/images/${name}` });
  });
});

app.post('/api/admin/periods/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const label = String(req.body.label || '').trim();
  const kind = String(req.body.kind || '').trim();
  const description = String(req.body.description || '').trim();
  if (!label) return res.status(400).json({ ok: false, error: '期次名称不能为空' });
  db.prepare('UPDATE periods SET label = ?, kind = ?, description = ?, updated_at = ? WHERE id = ?').run(
    label,
    kind,
    description,
    nowIso(),
    id
  );
  audit('period_update', { id, label });
  res.json({ ok: true });
});

app.post('/api/admin/import', requireAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: '请选择文件' });
    const original = req.file.originalname || 'upload';
    const ext = path.extname(original).toLowerCase();
    const periodLabel = String(req.body.label || path.parse(original).name).trim();
    const kind = String(req.body.kind || '').trim();
    const description = String(req.body.description || '').trim();

    if (ext === '.pdf') {
      const target = path.join(DATA_DIR, 'uploads', `${Date.now()}-${original}`);
      fs.renameSync(req.file.path, target);
      const summary = await runPdfImport(target, periodLabel, kind, description);
      audit('import_pdf', summary);
      return res.json({ ok: true, summary });
    }

    if (['.xlsx', '.xls', '.csv'].includes(ext)) {
      const summary = importSheet(req.file.path, ext, periodLabel, kind, description, original);
      fs.unlinkSync(req.file.path);
      audit('import_sheet', summary);
      return res.json({ ok: true, summary });
    }

    fs.unlinkSync(req.file.path);
    res.status(400).json({ ok: false, error: '只支持 pdf / xlsx / csv' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || '导入失败' });
  }
});

app.post('/api/admin/reimport-source', requireAdmin, async (_req, res) => {
  try {
    if (!fs.existsSync(PDF_SOURCE)) {
      return res.status(400).json({ ok: false, error: `找不到数据目录：${PDF_SOURCE}` });
    }
    const summary = await runPdfImport(PDF_SOURCE);
    setSetting(db, 'updatedAt', today());
    audit('reimport_source', summary);
    res.json({ ok: true, summary });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || '重新导入失败' });
  }
});

function runPdfImport(src, label, kind, description) {
  return new Promise((resolve, reject) => {
    const args = [
      path.join(ROOT, 'scripts', 'import_pdfs.py'),
      '--src',
      src,
      '--db',
      path.join(DATA_DIR, 'gift.db'),
    ];
    const child = spawn(PYTHON, args, { cwd: ROOT });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString();
    });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(err || out || 'PDF 导入失败'));
      if (label && fs.statSync(src).isFile()) {
        const period = db.prepare('SELECT id FROM periods WHERE source_file = ? OR label = ?').get(path.basename(src), label);
        if (period) {
          db.prepare('UPDATE periods SET label = ?, kind = COALESCE(NULLIF(?, ""), kind), description = COALESCE(NULLIF(?, ""), description) WHERE id = ?').run(
            label,
            kind || '',
            description || '',
            period.id
          );
        }
      }
      resolve({ log: out.slice(-2000) });
    });
  });
}

function importSheet(filePath, ext, label, kind, description, original) {
  const workbook = ext === '.csv'
    ? XLSX.read(fs.readFileSync(filePath, 'utf8'), { type: 'string' })
    : XLSX.readFile(filePath);
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (!rows.length) throw new Error('表格是空的');

  const header = rows[0].map((cell) => String(cell || '').replace(/\s/g, ''));
  const idx = {
    tracking: header.findIndex((h) => h.includes('单号')),
    nickname: header.findIndex((h) => h.includes('昵称') || h.includes('抖音ID')),
    account: header.findIndex((h) => h.includes('抖音号')),
    item: header.findIndex((h) => h.includes('备注') || h.includes('内容')),
    note: header.findIndex((h) => h.includes('异常')),
    date: header.findIndex((h) => h.includes('日期')),
  };
  if (idx.account < 0) throw new Error('表头里需要有“抖音号”');

  const now = nowIso();
  db.prepare(
    `INSERT INTO periods(label, kind, description, source_file, sort_order, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(label) DO UPDATE SET kind=excluded.kind, description=excluded.description, source_file=excluded.source_file, updated_at=excluded.updated_at`
  ).run(label, kind, description, original, 999, now);
  const periodId = db.prepare('SELECT id FROM periods WHERE label = ?').get(label).id;
  db.prepare('DELETE FROM records WHERE period_id = ?').run(periodId);

  const insert = db.prepare(
    `INSERT INTO records(period_id, account, nickname, item, tracking, shipped_at, pending, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let count = 0;
  for (const row of rows.slice(1)) {
    const account = normalizeAccount(row[idx.account]);
    if (!account || /[^\x20-\x7e]/.test(account) || account.includes('*')) continue;
    const tracking = String(idx.tracking >= 0 ? row[idx.tracking] : '').trim();
    const note = String(idx.note >= 0 ? row[idx.note] : '').trim();
    const pending = note && !tracking ? 1 : 0;
    insert.run(
      periodId,
      account,
      String(idx.nickname >= 0 ? row[idx.nickname] : '').trim(),
      String(idx.item >= 0 ? row[idx.item] : '').trim(),
      tracking,
      String(idx.date >= 0 ? row[idx.date] : '').trim(),
      pending,
      pending ? note : ''
    );
    count += 1;
  }
  setSetting(db, 'updatedAt', today());
  return { label, records: count };
}

app.use(express.static(path.join(ROOT, 'public')));
app.get('*', (_req, res) => {
  res.sendFile(path.join(ROOT, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`小薯条福利社已启动: http://127.0.0.1:${PORT}`);
});

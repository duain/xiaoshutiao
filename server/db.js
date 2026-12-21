'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'gift.db');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function openDb() {
  ensureDir(DATA_DIR);
  ensureDir(path.join(DATA_DIR, 'uploads'));
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS periods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      source_file TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      period_id INTEGER NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      item TEXT NOT NULL DEFAULT '',
      tracking TEXT NOT NULL DEFAULT '',
      shipped_at TEXT NOT NULL DEFAULT '',
      pending INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      FOREIGN KEY(period_id) REFERENCES periods(id)
    );
    CREATE INDEX IF NOT EXISTS idx_records_account ON records(account);
    CREATE INDEX IF NOT EXISTS idx_records_period ON records(period_id);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      item TEXT NOT NULL DEFAULT '',
      contact TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

function getSetting(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

function setSetting(db, key, value) {
  const stored = typeof value === 'string' ? value : JSON.stringify(value);
  db.prepare(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, stored);
}

const DEFAULT_CONTACTS = [
  {
    name: '栀锦',
    douyinId: '_54009278149',
    url: 'https://www.douyin.com/user/MS4wLjABAAAAicShwUNY0v41ZoHEmRUCdrsI04NODsk-UaVoKnI90Btvq8jN_a4B5ruTrTVlOCMJ',
  },
  {
    name: '莉莉',
    douyinId: 'ShirleyX01010',
    url: 'https://www.douyin.com/user/MS4wLjABAAAAPJdsk4smF20yMmXceSGP1LHDIaWtctvouUawp9CA2hU',
  },
  {
    name: '薯条码头铺',
    douyinId: 'mtstp',
    url: 'https://www.douyin.com/user/MS4wLjABAAAAf5jyal8cyH7KeOxrz9apvb8BOeLo1945WSmZqosKIzfkvYk5N8GzvGquqWmkqEqM',
  },
];

function isDouyinProfile(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:' && (parsed.hostname === 'www.douyin.com' || parsed.hostname === 'douyin.com') && parsed.pathname.startsWith('/user/');
  } catch {
    return false;
  }
}

function normalizeContacts(value) {
  const source = Array.isArray(value) ? value : DEFAULT_CONTACTS;
  return source
    .map((item) => ({
      name: String(item?.name || '').trim().slice(0, 32),
      douyinId: String(item?.douyinId || '').trim().replace(/^@/, '').slice(0, 64),
      url: String(item?.url || '').trim(),
    }))
    .filter((item) => item.name && item.douyinId && isDouyinProfile(item.url))
    .slice(0, 8);
}

function ensureContacts(db) {
  const current = getSetting(db, 'contacts', null);
  const contacts = normalizeContacts(current);
  if (!contacts.length) {
    setSetting(db, 'contacts', DEFAULT_CONTACTS);
    return DEFAULT_CONTACTS;
  }
  if (!Array.isArray(current) || JSON.stringify(current) !== JSON.stringify(contacts)) {
    setSetting(db, 'contacts', contacts);
  }
  return contacts;
}

const DEFAULT_QR = '/images/qr-form.svg';

const DEFAULT_OPENS = [
  {
    id: 'level-2026-12',
    kind: '等级礼',
    label: '2026年12月',
    from: '2026-12-15',
    to: '2026-12-31',
    enabled: true,
    forced: false,
    desc: '按当前等级填写 12 / 14 / 16 / 18 / 20 级',
    qr: DEFAULT_QR,
    formUrl: '',
  },
  {
    id: 'member-2026-12',
    kind: '会员礼',
    label: '2026年12+1月',
    from: '2026-12-15',
    to: '2026-12-31',
    enabled: true,
    forced: false,
    desc: 'A / B / C 档，本期有两项就分开填',
    qr: DEFAULT_QR,
    formUrl: '',
  },
];

function isSafeFormUrl(value) {
  const text = String(value || '').trim();
  if (!text) return true;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSafeQr(value) {
  const text = String(value || '').trim();
  if (!text || text.includes('..')) return false;
  if (text === DEFAULT_QR || text.startsWith('/images/')) return /^\/images\/[A-Za-z0-9._-]+$/.test(text);
  if (/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);/i.test(text)) return text.length <= 400000;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeOpens(value) {
  const source = Array.isArray(value) ? value : DEFAULT_OPENS;
  return source
    .map((item, index) => {
      const enabled = item?.enabled !== undefined ? !!item.enabled : item?.on !== false;
      const qr = isSafeQr(item?.qr) ? String(item.qr).trim() : DEFAULT_QR;
      const formUrl = isSafeFormUrl(item?.formUrl) ? String(item?.formUrl || '').trim() : '';
      return {
        id: String(item?.id || `open-${index + 1}`).trim().slice(0, 64) || `open-${index + 1}`,
        kind: String(item?.kind || '').trim().slice(0, 32),
        label: String(item?.label || '').trim().slice(0, 64),
        from: String(item?.from || '').trim().slice(0, 16),
        to: String(item?.to || '').trim().slice(0, 16),
        enabled,
        forced: !!item?.forced,
        desc: String(item?.desc || '').trim().slice(0, 200),
        qr,
        formUrl,
      };
    })
    .filter((item) => item.kind && item.label)
    .slice(0, 12);
}

function ensureOpens(db) {
  const current = getSetting(db, 'opens', null);
  const opens = normalizeOpens(current);
  if (!opens.length) {
    setSetting(db, 'opens', DEFAULT_OPENS);
    return DEFAULT_OPENS;
  }
  if (!Array.isArray(current) || JSON.stringify(current) !== JSON.stringify(opens)) {
    setSetting(db, 'opens', opens);
  }
  return opens;
}

function publicSettings(db) {
  return {
    siteName: getSetting(db, 'siteName', '小薯条福利社'),
    siteSub: getSetting(db, 'siteSub', '礼物进度查询'),
    help: getSetting(db, 'help', '栀锦 / 莉莉 / 薯条码头铺'),
    contacts: ensureContacts(db),
    updatedAt: getSetting(db, 'updatedAt', ''),
    queryHint: getSetting(db, 'queryHint', '请填写抖音号，不要填昵称。'),
    opens: ensureOpens(db),
  };
}

function maskAccount(account) {
  const text = String(account || '');
  if (text.length <= 6) return text;
  return `${text.slice(0, 3)}****${text.slice(-3)}`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function openState(item, todayStr = today()) {
  if (!item) return { status: 'closed', text: '未开放' };
  if (item.forced) return { status: 'open', text: '登记中' };
  const enabled = item.enabled !== undefined ? !!item.enabled : item.on !== false;
  if (!enabled) return { status: 'closed', text: '未开放' };
  if (item.from && todayStr < item.from) {
    const days = Math.round((new Date(item.from) - new Date(todayStr)) / 86400000);
    return { status: 'soon', text: days <= 0 ? '今天开启' : `${days} 天后开启`, days };
  }
  if (item.to && todayStr > item.to) return { status: 'closed', text: '已结束' };
  return { status: 'open', text: '登记中' };
}

module.exports = {
  ROOT,
  DATA_DIR,
  DB_PATH,
  openDb,
  getSetting,
  setSetting,
  publicSettings,
  maskAccount,
  today,
  openState,
  DEFAULT_CONTACTS,
  DEFAULT_OPENS,
  DEFAULT_QR,
  normalizeContacts,
  ensureContacts,
  normalizeOpens,
  ensureOpens,
  isSafeQr,
  isSafeFormUrl,
};

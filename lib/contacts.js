const fs = require('fs');
const path = require('path');
const { broadcast } = require('./sse');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
const OPEN_MODE_FILE = path.join(DATA_DIR, 'open-mode.json');

function loadContacts() {
  if (!fs.existsSync(CONTACTS_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf-8')); }
  catch { return {}; }
}

function saveContacts(c) {
  fs.writeFileSync(CONTACTS_FILE, JSON.stringify(c, null, 2));
  broadcast('contacts', c);
}

function loadUsage() {
  if (!fs.existsSync(USAGE_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(USAGE_FILE, 'utf-8')); }
  catch { return {}; }
}

function saveUsage(u) { fs.writeFileSync(USAGE_FILE, JSON.stringify(u)); }

function todayKey() { return new Date().toISOString().slice(0, 10); }

function getUsageToday(phone) {
  const u = loadUsage();
  return (u[todayKey()] && u[todayKey()][phone]) || 0;
}

function incrementUsage(phone) {
  const u = loadUsage();
  const day = todayKey();
  if (!u[day]) {
    for (const k of Object.keys(u)) { if (k !== day) delete u[k]; }
    u[day] = {};
  }
  u[day][phone] = (u[day][phone] || 0) + 1;
  saveUsage(u);
  return u[day][phone];
}

function isOpenMode() {
  if (!fs.existsSync(OPEN_MODE_FILE)) return true;
  try { return JSON.parse(fs.readFileSync(OPEN_MODE_FILE, 'utf-8')).open; }
  catch { return true; }
}

function setOpenMode(open) {
  fs.writeFileSync(OPEN_MODE_FILE, JSON.stringify({ open }));
}

function checkAccess(phone) {
  if (isOpenMode()) return { allowed: true };

  const contacts = loadContacts();
  const entry = contacts[phone];

  if (!entry) return { allowed: false, reason: 'not_contact' };
  if (entry.blocked) return { allowed: false, reason: 'blocked' };

  if (entry.limit && entry.limit > 0) {
    const used = getUsageToday(phone);
    if (used >= entry.limit) {
      return {
        allowed: false,
        reason: 'limit',
        message: entry.limitMsg || `You've reached your daily message limit (${entry.limit}). Try again tomorrow!`,
      };
    }
  }

  return { allowed: true };
}

module.exports = {
  loadContacts,
  saveContacts,
  loadUsage,
  saveUsage,
  getUsageToday,
  incrementUsage,
  isOpenMode,
  setOpenMode,
  checkAccess,
};

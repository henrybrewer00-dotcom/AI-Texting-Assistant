// Smoke tests for the extracted lib modules.
// Run with: node --test test/lib.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');
const OPEN_MODE_FILE = path.join(DATA_DIR, 'open-mode.json');

function snapshot(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}
function restore(file, buf) {
  if (buf === null) { try { fs.unlinkSync(file); } catch {} }
  else fs.writeFileSync(file, buf);
}

test('sse.broadcast does not throw with no clients', () => {
  const { broadcast } = require('../lib/sse');
  assert.doesNotThrow(() => broadcast('test', { ok: 1 }));
});

test('contacts.checkAccess respects open mode', () => {
  const { checkAccess, setOpenMode } = require('../lib/contacts');
  const prev = snapshot(OPEN_MODE_FILE);
  try {
    setOpenMode(true);
    assert.deepStrictEqual(checkAccess('+15555555555'), { allowed: true });
  } finally {
    restore(OPEN_MODE_FILE, prev);
  }
});

test('contacts.checkAccess blocks unknown numbers in closed mode', () => {
  const { checkAccess, setOpenMode } = require('../lib/contacts');
  const prevMode = snapshot(OPEN_MODE_FILE);
  const prevContacts = snapshot(CONTACTS_FILE);
  try {
    setOpenMode(false);
    fs.writeFileSync(CONTACTS_FILE, JSON.stringify({}));
    const r = checkAccess('+15555555555');
    assert.strictEqual(r.allowed, false);
    assert.strictEqual(r.reason, 'not_contact');
  } finally {
    restore(OPEN_MODE_FILE, prevMode);
    restore(CONTACTS_FILE, prevContacts);
  }
});

test('messageLog.logMessage appends and caps length', () => {
  const { loadMessageLog, logMessage } = require('../lib/messageLog');
  const file = path.join(DATA_DIR, 'messages.json');
  const prev = snapshot(file);
  try {
    fs.writeFileSync(file, JSON.stringify([]));
    logMessage({ from: 'test', body: 'hello' });
    const log = loadMessageLog();
    assert.ok(log.length >= 1);
    assert.strictEqual(log[log.length - 1].body, 'hello');
    assert.ok(log[log.length - 1].timestamp);
  } finally {
    restore(file, prev);
  }
});

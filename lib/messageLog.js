const fs = require('fs');
const path = require('path');
const { broadcast } = require('./sse');

const DATA_DIR = path.join(__dirname, '..', 'data');
const MSG_LOG_FILE = path.join(DATA_DIR, 'messages.json');
const MAX_MESSAGES = 500;

function loadMessageLog() {
  if (!fs.existsSync(MSG_LOG_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(MSG_LOG_FILE, 'utf-8')); }
  catch { return []; }
}

function logMessage(entry) {
  const msgs = loadMessageLog();
  const full = { ...entry, timestamp: new Date().toISOString() };
  msgs.push(full);
  if (msgs.length > MAX_MESSAGES) msgs.splice(0, msgs.length - MAX_MESSAGES);
  fs.writeFileSync(MSG_LOG_FILE, JSON.stringify(msgs));
  broadcast('message', full);
}

module.exports = { loadMessageLog, logMessage, MAX_MESSAGES };

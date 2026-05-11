const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { TMP_DIR, PUBLIC_URL } = require('./paths');

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadFile(res.headers.location, dest).then(resolve).catch(reject);
      }
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(dest); });
    }).on('error', reject);
  });
}

function takeScreenshot() {
  const f = `ss-${Date.now()}.png`;
  execSync(`screencapture -x ${path.join(TMP_DIR, f)}`);
  return `${PUBLIC_URL}/files/${f}`;
}

function musicCommand(action) {
  const cmds = {
    play: `tell application "Music" to play`,
    pause: `tell application "Music" to pause`,
    next: `tell application "Music" to next track`,
    prev: `tell application "Music" to previous track`,
    current: `tell application "Music" to get name of current track & " - " & artist of current track`,
  };
  if (!cmds[action]) return null;
  try { return execSync(`osascript -e '${cmds[action]}'`, { timeout: 5000 }).toString().trim(); }
  catch (e) { return `Error: ${e.message}`; }
}

function getClipboard() {
  try { return execSync('pbpaste', { timeout: 3000 }).toString(); }
  catch { return '(empty)'; }
}

function setClipboard(text) {
  execSync(`echo ${JSON.stringify(text)} | pbcopy`, { timeout: 3000 });
}

module.exports = { downloadFile, takeScreenshot, musicCommand, getClipboard, setClipboard };

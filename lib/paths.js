const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const TMP_DIR = path.join(ROOT, 'tmp');
const MEMORY_DIR = path.join(ROOT, 'memory');
const NGROK_DOMAIN = process.env.NGROK_DOMAIN || 'your-domain.ngrok-free.dev';
const PUBLIC_URL = `https://${NGROK_DOMAIN}`;

module.exports = { ROOT, DATA_DIR, TMP_DIR, MEMORY_DIR, NGROK_DOMAIN, PUBLIC_URL };

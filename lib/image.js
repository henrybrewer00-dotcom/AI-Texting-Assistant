const path = require('path');
const { TMP_DIR, PUBLIC_URL } = require('./paths');
const { downloadFile } = require('./files');

async function generateImage(prompt) {
  const filename = `img-${Date.now()}.jpg`;
  const filepath = path.join(TMP_DIR, filename);
  const encoded = encodeURIComponent(prompt);
  const url = `https://image.pollinations.ai/prompt/${encoded}?width=1024&height=1024&model=flux&nologo=true`;
  await downloadFile(url, filepath);
  return { filepath, publicUrl: `${PUBLIC_URL}/files/${filename}` };
}

module.exports = { generateImage };

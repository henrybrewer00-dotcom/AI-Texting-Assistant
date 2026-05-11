const https = require('https');
const fs = require('fs');
const path = require('path');
const { TMP_DIR, PUBLIC_URL } = require('./paths');

const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // Rachel (calm, natural)

function generateVoice(text, voiceId = DEFAULT_VOICE_ID) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) return reject(new Error('No ElevenLabs key'));

    const body = JSON.stringify({
      text,
      model_id: 'eleven_turbo_v2_5',
      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
    });

    const filename = `voice-${Date.now()}.mp3`;
    const filepath = path.join(TMP_DIR, filename);
    const file = fs.createWriteStream(filepath);

    const req = https.request({
      hostname: 'api.elevenlabs.io',
      path: `/v1/text-to-speech/${voiceId}`,
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg',
      },
    }, (res) => {
      if (res.statusCode !== 200) {
        let err = '';
        res.on('data', c => err += c);
        res.on('end', () => reject(new Error(`TTS ${res.statusCode}: ${err.substring(0, 200)}`)));
        return;
      }
      res.pipe(file);
      file.on('finish', () => {
        file.close();
        resolve({ filepath, publicUrl: `${PUBLIC_URL}/files/${filename}` });
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('TTS timeout')); });
    req.write(body);
    req.end();
  });
}

module.exports = { DEFAULT_VOICE_ID, generateVoice };

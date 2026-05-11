const { SEARCH_WORDS, ACTION_WORDS } = require('./classifier');

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

const INSTANT_REPLIES = {
  'hi': () => pick(['Hey! What\'s up?', 'Hey!', 'Hi! What can I do for you?']),
  'hey': () => pick(['Hey! What\'s going on?', 'Hey! Need anything?', 'What\'s up?']),
  'hello': () => pick(['Hello! How can I help?', 'Hey there!', 'Hi! What\'s up?']),
  'sup': () => pick(['Not much! What do you need?', 'Hey! What\'s good?']),
  'yo': () => pick(['Yo! What\'s up?', 'Hey! What do you need?']),
  'thanks': () => pick(['You got it!', 'Anytime!', 'No problem!']),
  'thank you': () => pick(['Happy to help!', 'Anytime!', 'You\'re welcome!']),
  'ok': () => pick(['Let me know if you need anything else!', 'Cool!']),
  'gm': () => pick(['Good morning! What are we doing today?', 'Morning! What\'s on the agenda?']),
  'gn': () => pick(['Night! Talk tomorrow.', 'Goodnight!']),
  'good morning': () => pick(['Good morning! What can I help with?', 'Morning!']),
  'good night': () => pick(['Goodnight! Talk later.', 'Night!']),
};

const QUICK_ACKS = {
  email: [
    "Okay! Pulling up your Gmail right now",
    "On it — opening Gmail",
    "Sure, checking your inbox",
    "Got it, scanning Gmail",
    "Yep, hitting your inbox",
    "Working on Gmail right now",
    "One sec, opening your email",
  ],
  github: [
    "Okay! Hitting GitHub right now",
    "On it — checking your repos",
    "Sure, pulling that from GitHub",
    "Yep, looking at your GitHub",
    "Working on GitHub right now",
    "Checking GitHub for you",
  ],
  search: [
    "Okay! Looking that up",
    "On it — searching now",
    "Sure, hunting that down",
    "Let me dig into that",
    "Yep, checking",
    "Working on that right now",
  ],
  action: [
    "Okay, doing that now",
    "On it",
    "Yep, working on it",
    "Sure thing",
    "Got it — running that",
  ],
  image: [
    "Okay! Generating the image",
    "On it — drawing that up",
    "Sure, working on the image",
    "Yep, making it now 🎨",
    "Generating now, one sec",
  ],
  voice: [
    "Okay, recording the voice now",
    "On it — generating audio",
    "Sure, one sec for the voice",
  ],
  bg: [
    "Okay! Removing the background",
    "On it — cleaning that image up",
    "Sure, stripping the background now",
    "Working on the background removal",
  ],
  music: [
    "Okay! Working on Spotify",
    "On it — checking Spotify now",
    "Sure, hitting Spotify",
    "One sec, opening Spotify",
  ],
  podcast: [
    "Okay! Searching Spotify for podcasts",
    "On it — finding good podcasts",
    "Sure, hunting podcasts now",
    "Let me browse Spotify for you",
  ],
  reddit: [
    "Okay! Checking Reddit",
    "On it — pulling from Reddit",
    "Sure, hitting Reddit now",
  ],
  youtube: [
    "Okay! Searching YouTube",
    "On it — looking on YouTube",
    "Sure, hitting YouTube",
  ],
  calendar: [
    "Okay! Adding that to your calendar",
    "On it — scheduling now",
    "Sure, putting that on your calendar",
  ],
  reminder: [
    "Okay! Setting that reminder",
    "On it — locking in that reminder",
    "Sure, scheduling it",
  ],
  fact: [
    "Got it, noted",
    "Okay, saved",
    "Yep, remembering that",
    "Filed",
  ],
  generic: [
    "Okay! Working on that",
    "On it — one sec",
    "Sure, give me a moment",
    "Yep, working on it now",
    "Let me handle that",
    "Got it, on it",
  ],
};

function pickAck(text) {
  const t = text.toLowerCase();
  if (/podcast|podcasts/.test(t)) return pick(QUICK_ACKS.podcast);
  if (/spotify|play (music|song|track)|pause|skip|now playing/.test(t)) return pick(QUICK_ACKS.music);
  if (/email|inbox|gmail|draft.*to|reply to/.test(t)) return pick(QUICK_ACKS.email);
  if (/github|\brepo\b|pull request|\bissue|commit|branch|\bpr\b/.test(t)) return pick(QUICK_ACKS.github);
  if (/youtube|yt video/.test(t)) return pick(QUICK_ACKS.youtube);
  if (/reddit|r\/[a-z]+/.test(t)) return pick(QUICK_ACKS.reddit);
  if (/calendar|schedule|book.*meeting|add.*event|appointment/.test(t)) return pick(QUICK_ACKS.calendar);
  if (/^remind me|set a reminder|every (day|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|night)/.test(t)) return pick(QUICK_ACKS.reminder);
  if (/draw|generate.*image|make.*pic|make me a pic|draw me|create.*art|generate.*art/.test(t)) return pick(QUICK_ACKS.image);
  if (/remove.*background|remove.*bg|transparent.*background|cut.*out/.test(t)) return pick(QUICK_ACKS.bg);
  if (/voice (memo|reply|message)|reply.*voice|talk to me|say it/.test(t)) return pick(QUICK_ACKS.voice);
  if (/^remember|^note that|note this|don't forget/.test(t)) return pick(QUICK_ACKS.fact);
  if (SEARCH_WORDS.test(t)) return pick(QUICK_ACKS.search);
  if (ACTION_WORDS.test(t)) return pick(QUICK_ACKS.action);
  return pick(QUICK_ACKS.generic);
}

function shouldSkipAck(text) {
  if (!text) return true;
  const t = text.trim();
  if (t.length < 8) return true;
  if (/^(yo|hey|hi|hello|sup|wassup|lol|haha|nice|cool|ok|kk|ty|thx|true|same|fr|gm|gn)[\s.!?😄😂🙏🫡]*$/i.test(t)) return true;
  return false;
}

module.exports = { INSTANT_REPLIES, QUICK_ACKS, pick, pickAck, shouldSkipAck };

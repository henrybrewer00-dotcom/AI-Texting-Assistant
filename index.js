require('dotenv').config();
const express = require('express');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const cron = require('node-cron');
const SendblueAPI = require('sendblue');

const app = express();
app.use(express.json());
app.use('/files', express.static(path.join(__dirname, 'tmp')));

// Dashboard auth: gate non-GET requests when DASHBOARD_TOKEN is set.
// Why: ngrok exposes /api/* mutators (contacts, memory, skills, reminders) publicly.
// How: clients pass token via X-Dashboard-Token header or ?token= query.
// If DASHBOARD_TOKEN is unset, behavior is unchanged (no auth) — backwards compatible.
const DASHBOARD_TOKEN = process.env.DASHBOARD_TOKEN;
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.path === '/webhook') return next();
  if (!DASHBOARD_TOKEN) return next();
  const provided = req.get('X-Dashboard-Token') || req.query.token;
  if (provided === DASHBOARD_TOKEN) return next();
  return res.status(401).json({ error: 'unauthorized' });
});

const sendblue = new SendblueAPI({
  apiKey: process.env.SENDBLUE_API_KEY,
  apiSecret: process.env.SENDBLUE_API_SECRET,
});

const SENDBLUE_NUMBER = process.env.SENDBLUE_NUMBER;
const CLAUDE_PATH = process.env.CLAUDE_PATH || 'claude';
const MEMORY_DIR = path.join(__dirname, 'memory');
const TMP_DIR = path.join(__dirname, 'tmp');
const DATA_DIR = path.join(__dirname, 'data');
const NGROK_DOMAIN = process.env.NGROK_DOMAIN || 'your-domain.ngrok-free.dev';
const PUBLIC_URL = `https://${NGROK_DOMAIN}`;

// Ensure directories exist
for (const d of [DATA_DIR, TMP_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

// Extracted to ./lib — see lib/contacts.js, lib/sse.js, lib/messageLog.js
const { sseClients, broadcast } = require('./lib/sse');
const {
  loadContacts, saveContacts,
  loadUsage, saveUsage,
  getUsageToday, incrementUsage,
  isOpenMode, setOpenMode,
  checkAccess,
} = require('./lib/contacts');
const { loadMessageLog, logMessage } = require('./lib/messageLog');
const { INSTANT_REPLIES, QUICK_ACKS, pick, pickAck, shouldSkipAck } = require('./lib/replies');
const { ACTION_WORDS, SEARCH_WORDS, classifyMessage } = require('./lib/classifier');

// ============================================================
// PERSISTENT REMINDERS (one-shot + recurring)
// ============================================================

const REMINDERS_FILE = path.join(DATA_DIR, 'reminders.json');
const activeTimers = new Map();   // id -> timeout
const activeCrons = new Map();    // id -> cron task

function loadReminders() {
  if (!fs.existsSync(REMINDERS_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(REMINDERS_FILE, 'utf-8')); }
  catch { return []; }
}

function saveReminders(reminders) {
  fs.writeFileSync(REMINDERS_FILE, JSON.stringify(reminders, null, 2));
  broadcast('reminders', reminders);
}

async function recordFire(reminderId) {
  try {
    await supabaseRequest('/prism_cron_fires', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ reminder_id: reminderId, last_fired: new Date().toISOString() }),
    });
  } catch (e) { console.error('   recordFire failed:', e.message); }
}

async function getLastFire(reminderId) {
  try {
    const rows = await supabaseRequest(`/prism_cron_fires?reminder_id=eq.${encodeURIComponent(reminderId)}&select=last_fired`);
    return rows?.[0]?.last_fired ? new Date(rows[0].last_fired).getTime() : 0;
  } catch { return 0; }
}

// Pre-fetch helpful context for AI reminders so Claude doesn't have to scrape
async function buildReminderContext(prompt) {
  const lower = prompt.toLowerCase();
  const blocks = [];
  const tasks = [];

  if (/weather|brief|morning|forecast|rain|temperature/.test(lower)) {
    tasks.push((async () => {
      try {
        const data = await getWeather();
        blocks.push(`[Today's weather (Lafayette CA)]\n${summarizeWeather(data)}`);
      } catch {}
    })());
  }

  if (/hacker news|hn|tech|vibecoding|brief|coding/.test(lower)) {
    tasks.push((async () => {
      try {
        const stories = await getHNTop(8);
        blocks.push(`[Hacker News top right now]\n` + stories.map((s, i) => `${i + 1}. ${s.title} (${s.score} pts) — ${s.url}`).join('\n'));
      } catch {}
    })());
  }

  // Product Hunt — daily launches (always include for briefs/startup-y prompts)
  if (/brief|startup|product hunt|launch|new product/.test(lower)) {
    tasks.push((async () => {
      try {
        const items = await getProductHuntToday(8);
        if (items.length) {
          blocks.push(`[Product Hunt today's launches]\n` + items.map((p, i) => `${i + 1}. ${p.title} — ${p.description.substring(0, 100)} — ${p.url}`).join('\n'));
        }
      } catch {}
    })());
  }

  // GitHub trending repos (for tech/coding/brief)
  if (/brief|trending|github|coding|tech|vibecoding/.test(lower)) {
    tasks.push((async () => {
      try {
        const repos = await getGitHubTrending('', 'daily', 8);
        if (repos.length) {
          blocks.push(`[GitHub trending today]\n` + repos.map((r, i) => `${i + 1}. ${r.repo}${r.language ? ' (' + r.language + ')' : ''}${r.today_stars ? ' +' + r.today_stars + '⭐' : ''} — ${r.description.substring(0, 80)}`).join('\n'));
        }
      } catch {}
    })());
  }

  // Show HN — for startup/indie discovery
  if (/brief|show hn|startup|indie|launch/.test(lower)) {
    tasks.push((async () => {
      try {
        const items = await getShowHN(6);
        if (items.length) {
          blocks.push(`[Recent Show HN posts]\n` + items.map((s, i) => `${i + 1}. ${s.title} (${s.points || 0} pts) — ${s.url}`).join('\n'));
        }
      } catch {}
    })());
  }

  // Spotify recently played (for personalized music/podcast picks)
  if (/spotify|podcast|music|listening|brief/.test(lower)) {
    tasks.push((async () => {
      try {
        const data = await spotify.getRecentlyPlayed(8);
        const items = data.items || [];
        if (items.length) {
          blocks.push(`[Henry's recent Spotify plays]\n` + items.slice(0, 6).map(i => `• ${i.track?.name || '?'} — ${(i.track?.artists || []).map(a => a.name).join(', ')}`).join('\n'));
        }
      } catch {}
    })());
  }

  await Promise.all(tasks);
  return blocks.length > 0 ? '\n\n' + blocks.join('\n\n') : '';
}

async function fireReminder(phone, message, id, isRecurring, prompt) {
  let succeeded = false;
  try {
    let text;
    if (prompt) {
      // AI-powered reminder — run Claude to generate the content
      console.log(`  Running AI reminder for ${phone}: ${prompt.substring(0, 50)}...`);
      // Pre-fetch weather + HN if relevant — saves Claude from scraping
      const ctx = await buildReminderContext(prompt);
      if (ctx) prompt = prompt + ctx;
      // Long timeout (5 min) since these often involve multiple MCP tool calls
      try {
        text = await runAI(prompt, 'action', phone, { timeoutMs: 300000 });
      } catch (e1) {
        console.log(`   first attempt failed: ${e1.message.substring(0, 80)} — retrying once`);
        text = await runAI(prompt, 'action', phone, { timeoutMs: 300000 });
      }
    } else {
      text = isRecurring ? message : `Reminder: ${message}`;
    }
    await sendReply(phone, text);
    logMessage({ direction: 'out', phone, content: text, mode: prompt ? 'ai-reminder' : 'reminder' });
    succeeded = true;
    if (id) await recordFire(id);  // Only record after a successful send so catchup retries on failure
  } catch (err) {
    console.error(`Reminder fire failed:`, err.message);
    // For static reminders, still send the static text (no AI involved → "AI summary failed" makes no sense)
    if (!prompt) {
      const fallback = isRecurring ? message : `Reminder: ${message}`;
      try {
        await sendReply(phone, fallback);
        logMessage({ direction: 'out', phone, content: fallback, mode: 'reminder' });
        succeeded = true;
        if (id) await recordFire(id);
      } catch {}
    } else {
      // AI reminder failed entirely — log + leave un-recorded so catchup retries within the day
      const note = `Brief failed (${err.message.substring(0, 80)}). Will retry within ~5 min.`;
      logMessage({ direction: 'out', phone, content: note, mode: 'reminder-fail' });
      console.log(`   (not recording fire — catchup will retry)`);
    }
  }
  if (!isRecurring && succeeded) {
    activeTimers.delete(id);
    saveReminders(loadReminders().filter(r => r.id !== id));
  }
}

function armOneShot(r) {
  const delay = r.fireTime - Date.now();
  if (delay <= 0) return false;
  const timeout = setTimeout(() => fireReminder(r.phone, r.message, r.id, false, r.prompt), delay);
  activeTimers.set(r.id, timeout);
  return true;
}

function armRecurring(r) {
  if (!cron.validate(r.cron)) return false;
  const task = cron.schedule(r.cron, () => fireReminder(r.phone, r.message, r.id, true, r.prompt));
  activeCrons.set(r.id, task);
  return true;
}

function scheduleOneShot(phone, message, fireTime, prompt) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const r = { id, phone, message, type: 'once', fireTime, createdAt: Date.now() };
  if (prompt) r.prompt = prompt;
  if (!armOneShot(r)) return null;
  const reminders = loadReminders();
  reminders.push(r);
  saveReminders(reminders);
  return { id, fireTime: new Date(fireTime) };
}

function scheduleRecurring(phone, message, cronExpr, prompt) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const r = { id, phone, message, type: 'recurring', cron: cronExpr, createdAt: Date.now() };
  if (prompt) r.prompt = prompt;
  if (!armRecurring(r)) return null;
  const reminders = loadReminders();
  reminders.push(r);
  saveReminders(reminders);
  return { id, cron: cronExpr };
}

function cancelReminder(id) {
  if (activeTimers.has(id)) { clearTimeout(activeTimers.get(id)); activeTimers.delete(id); }
  if (activeCrons.has(id)) { activeCrons.get(id).stop(); activeCrons.delete(id); }
  saveReminders(loadReminders().filter(r => r.id !== id));
}

function initReminders() {
  const reminders = loadReminders();
  const kept = [];
  for (const r of reminders) {
    if (r.type === 'once') { if (armOneShot(r)) kept.push(r); }
    else if (r.type === 'recurring') { if (armRecurring(r)) kept.push(r); }
  }
  saveReminders(kept);
  console.log(`  Loaded ${kept.length} reminders (${activeTimers.size} one-shot, ${activeCrons.size} recurring)`);
}

// ---- AI tag processing (CRON / IMAGE / VOICE) ----

const CRON_TAG_RE = /<CRON\s+([^>]+?)\s*\/?>/gi;
const IMAGE_TAG_RE = /<IMAGE\s+([^>]+?)\s*\/?>/gi;
const VOICE_TAG_RE = /<VOICE>([\s\S]*?)<\/VOICE>/gi;
const REMEMBER_TAG_RE = /<REMEMBER>([\s\S]*?)<\/REMEMBER>/gi;
const FORGET_TAG_RE = /<FORGET>([\s\S]*?)<\/FORGET>/gi;
const EVENT_TAG_RE = /<EVENT\s+([^>]+?)\s*\/?>/gi;
const TOOL_TAG_RE = /<TOOL\s+action="([^"]+)"\s+args=(?:'([^']*)'|"([^"]*)")\s*\/?>/gi;
const GOAL_TAG_RE = /<GOAL\s+([^>]+?)\s*\/?>/gi;
const GOAL_UPDATE_TAG_RE = /<GOAL_UPDATE\s+([^>]+?)\s*\/?>/gi;
const GOAL_DONE_TAG_RE = /<GOAL_DONE\s+([^>]+?)\s*\/?>/gi;
const SKILL_CREATE_TAG_RE = /<SKILL_CREATE\s+name="([^"]+)"\s+instructions="([^"]+)"\s*\/?>/gi;
const MODE_TAG_RE = /<MODE>([\s\S]*?)<\/MODE>/gi;

function parseTagAttrs(attrStr) {
  const attrs = {};
  const re = /(\w+)\s*=\s*(["'])((?:(?!\2).)*)\2/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) attrs[m[1].toLowerCase()] = m[3];
  return attrs;
}

// Process AI response tags. Returns { cleanedResponse, cronsCreated[], imagePrompt, voiceText }
function processAITags(response, phone) {
  const cronsCreated = [];
  let imagePrompt = null;
  let voiceText = null;

  let cleaned = response;

  // CRON tags → schedule recurring reminders
  cleaned = cleaned.replace(CRON_TAG_RE, (match, attrStr) => {
    const a = parseTagAttrs(attrStr);
    if (!a.cron || !cron.validate(a.cron)) return '';
    const result = scheduleRecurring(phone, a.label || 'AI task', a.cron, a.prompt || null);
    if (result) cronsCreated.push({ label: a.label, cron: a.cron, id: result.id });
    return '';
  });

  // IMAGE tags → capture the prompt for image generation (first one wins)
  cleaned = cleaned.replace(IMAGE_TAG_RE, (match, attrStr) => {
    const a = parseTagAttrs(attrStr);
    if (a.prompt && !imagePrompt) imagePrompt = a.prompt;
    return '';
  });

  // VOICE tags → capture text to speak (first one wins)
  cleaned = cleaned.replace(VOICE_TAG_RE, (match, inner) => {
    if (inner && !voiceText) voiceText = inner.trim();
    return '';
  });

  // REMEMBER tags → append to global facts (ONLY for owner)
  const facts = [];
  cleaned = cleaned.replace(REMEMBER_TAG_RE, (match, inner) => {
    if (inner && inner.trim()) facts.push(inner.trim());
    return '';
  });
  if (facts.length > 0 && phone === OWNER_PHONE) {
    for (const fact of facts) {
      appendGlobalFact(fact).catch(e => console.error(`   REMEMBER failed: ${e.message}`));
    }
    console.log(`   Stored ${facts.length} global fact(s) for owner`);
  } else if (facts.length > 0) {
    console.log(`   REMEMBER ignored (not owner)`);
  }

  // FORGET tags → delete any structured fact matching the keyword (case-insensitive)
  const forgetKeywords = [];
  cleaned = cleaned.replace(FORGET_TAG_RE, (match, inner) => {
    if (inner && inner.trim()) forgetKeywords.push(inner.trim());
    return '';
  });
  if (forgetKeywords.length > 0) {
    for (const kw of forgetKeywords) {
      forgetFactsMatching(phone, kw).catch(e => console.error(`   FORGET failed: ${e.message}`));
    }
    console.log(`   FORGET: deleting facts matching ${forgetKeywords.join(', ')}`);
  }

  // EVENT tags → create calendar entries
  const eventsCreated = [];
  cleaned = cleaned.replace(EVENT_TAG_RE, (match, attrStr) => {
    const a = parseTagAttrs(attrStr);
    if (!a.title || !a.start) return '';
    eventsCreated.push({
      title: a.title,
      start_at: a.start,
      end_at: a.end || null,
      location: a.location || null,
      notes: a.notes || null,
      notify_minutes: a.notify ? parseInt(a.notify) : 15,
    });
    return '';
  });
  if (eventsCreated.length > 0) {
    for (const ev of eventsCreated) {
      createEvent(phone, ev).then(r => r && console.log(`   📅 created event "${ev.title}"`)).catch(e => console.error(`   EVENT failed: ${e.message}`));
    }
  }

  // TOOL tags → execute via Composio (background, fire-and-confirm)
  const toolCalls = [];
  cleaned = cleaned.replace(TOOL_TAG_RE, (match, action, args1, args2) => {
    const args = args1 || args2 || '{}';
    try {
      const parsed = JSON.parse(args);
      toolCalls.push({ action, args: parsed });
    } catch { console.error(`   TOOL: bad args JSON for ${action}`); }
    return '';
  });
  if (toolCalls.length > 0) {
    for (const tc of toolCalls) {
      executeComposioTool(phone, tc.action, tc.args).catch(e => console.error(`   TOOL ${tc.action} failed: ${e.message}`));
    }
  }

  // SKILL_CREATE tags → owner only — create a custom skill from a chat
  const skillsCreated = [];
  cleaned = cleaned.replace(SKILL_CREATE_TAG_RE, (match, name, instructions) => {
    if (phone === OWNER_PHONE && name && instructions) {
      skillsCreated.push({ name: name.toLowerCase().trim(), instructions });
    }
    return '';
  });
  if (skillsCreated.length > 0) {
    for (const s of skillsCreated) {
      createSkill(phone, s.name, s.instructions, '', true).catch(e => console.error(`   SKILL_CREATE failed: ${e.message}`));
    }
    console.log(`   🎓 created skill(s): ${skillsCreated.map(s => s.name).join(', ')}`);
  }

  // MODE tags → switch personality mode (any contact can do this for themselves)
  let modeRequested = null;
  cleaned = cleaned.replace(MODE_TAG_RE, (match, inner) => {
    const m = inner.trim().toLowerCase();
    if (MODES.hasOwnProperty(m)) modeRequested = m;
    return '';
  });
  if (modeRequested) {
    setMode(phone, modeRequested).catch(e => console.error(`   MODE failed: ${e.message}`));
    console.log(`   🎭 mode → ${modeRequested}`);
  }

  // GOAL tags → create a new accountability goal (owner only)
  const goalsCreated = [];
  cleaned = cleaned.replace(GOAL_TAG_RE, (match, attrStr) => {
    const a = parseTagAttrs(attrStr);
    if (phone === OWNER_PHONE && a.name) {
      goalsCreated.push({ name: a.name, description: a.description || null, deadline: a.deadline || null });
    }
    return '';
  });
  if (goalsCreated.length > 0) {
    for (const g of goalsCreated) {
      createGoal(phone, g).then(r => r && console.log(`   🎯 goal created: ${g.name}`)).catch(e => console.error(`   GOAL failed: ${e.message}`));
    }
  }

  // GOAL_UPDATE tags → log a status update on an existing goal
  const goalUpdates = [];
  cleaned = cleaned.replace(GOAL_UPDATE_TAG_RE, (match, attrStr) => {
    const a = parseTagAttrs(attrStr);
    if (phone === OWNER_PHONE && a.name && a.note) {
      goalUpdates.push({ name: a.name, note: a.note });
    }
    return '';
  });
  if (goalUpdates.length > 0) {
    for (const u of goalUpdates) {
      getGoal(phone, u.name).then(g => {
        if (g) return logGoalUpdate(g.id, u.note);
      }).catch(e => console.error(`   GOAL_UPDATE failed: ${e.message}`));
    }
  }

  // GOAL_DONE tags → mark a goal complete (or abandoned)
  const goalCompletions = [];
  cleaned = cleaned.replace(GOAL_DONE_TAG_RE, (match, attrStr) => {
    const a = parseTagAttrs(attrStr);
    if (phone === OWNER_PHONE && a.name) {
      goalCompletions.push({ name: a.name, status: (a.status === 'abandoned' ? 'abandoned' : 'done') });
    }
    return '';
  });
  if (goalCompletions.length > 0) {
    for (const c of goalCompletions) {
      getGoal(phone, c.name).then(g => {
        if (g) return updateGoalStatus(g.id, c.status);
      }).catch(e => console.error(`   GOAL_DONE failed: ${e.message}`));
    }
  }

  return { cleanedResponse: cleaned.trim(), cronsCreated, imagePrompt, voiceText, factsStored: facts.length, eventsCreated: eventsCreated.length, toolCalls: toolCalls.length, skillsCreated: skillsCreated.length, modeRequested, goalsCreated: goalsCreated.length, goalUpdates: goalUpdates.length, goalCompletions: goalCompletions.length };
}

// ---- Delay parsing (relative: "30m", "2h", "1h30m") ----

function parseDelay(text) {
  let ms = 0;
  const h = text.match(/(\d+)\s*h(?:our|r)?s?/i);
  const m = text.match(/(\d+)\s*m(?:in(?:ute)?)?s?/i);
  const s = text.match(/(\d+)\s*s(?:ec(?:ond)?)?s?/i);
  if (h) ms += parseInt(h[1]) * 3600000;
  if (m) ms += parseInt(m[1]) * 60000;
  if (s) ms += parseInt(s[1]) * 1000;
  return ms;
}

// ---- Recurring pattern parsing ("every day at 9am" -> cron) ----

function parseRecurring(text) {
  const t = text.toLowerCase();

  // "every day at 9am" / "daily at 9:30pm"
  let match = t.match(/(?:every\s*day|daily)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (match) {
    let hour = parseInt(match[1]);
    const min = match[2] ? parseInt(match[2]) : 0;
    if (match[3]?.toLowerCase() === 'pm' && hour < 12) hour += 12;
    if (match[3]?.toLowerCase() === 'am' && hour === 12) hour = 0;
    return `${min} ${hour} * * *`;
  }

  // "every morning"
  if (/every\s*morning/i.test(t)) return '0 8 * * *';
  // "every night" / "every evening"
  if (/every\s*(night|evening)/i.test(t)) return '0 21 * * *';
  // "every hour"
  if (/every\s*hour/i.test(t)) return '0 * * * *';
  // "every N hours"
  match = t.match(/every\s*(\d+)\s*hours?/i);
  if (match) return `0 */${parseInt(match[1])} * * *`;

  // "every monday at 10am"
  const days = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
                 sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  match = t.match(/every\s+(sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (match) {
    const day = days[match[1].toLowerCase()];
    let hour = parseInt(match[2]);
    const min = match[3] ? parseInt(match[3]) : 0;
    if (match[4]?.toLowerCase() === 'pm' && hour < 12) hour += 12;
    if (match[4]?.toLowerCase() === 'am' && hour === 12) hour = 0;
    return `${min} ${hour} * * ${day}`;
  }

  // "every weekday at 9am"
  match = t.match(/every\s*weekday\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (match) {
    let hour = parseInt(match[1]);
    const min = match[2] ? parseInt(match[2]) : 0;
    if (match[3]?.toLowerCase() === 'pm' && hour < 12) hour += 12;
    if (match[3]?.toLowerCase() === 'am' && hour === 12) hour = 0;
    return `${min} ${hour} * * 1-5`;
  }

  return null;
}

// ============================================================
// SUPABASE CLIENT (memory + global facts)
// ============================================================

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const OWNER_PHONE = process.env.OWNER_PHONE || '';

async function supabaseRequest(path, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('Supabase not configured');
  const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    ...options,
    headers: {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).substring(0, 200)}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// Mirror the local memory file to Supabase (fire-and-forget)
function syncMemoryToSupabase(phone, summary, recent) {
  supabaseRequest('/prism_memories', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ phone, summary, recent, updated_at: new Date().toISOString() }),
  }).catch(e => console.error(`   sync failed: ${e.message}`));
}

// ---- GLOBAL FACTS (owner-only) ----

let globalFactsCache = { owner_phone: OWNER_PHONE, facts: '', loaded: 0 };

async function loadGlobalFacts() {
  // 5s cache to avoid hammering DB on every message
  if (Date.now() - globalFactsCache.loaded < 5000 && globalFactsCache.loaded > 0) return globalFactsCache;
  try {
    const rows = await supabaseRequest('/prism_global_facts?id=eq.1&select=*');
    if (rows && rows[0]) {
      globalFactsCache = { ...rows[0], loaded: Date.now() };
      return globalFactsCache;
    }
  } catch (e) { console.error('loadGlobalFacts failed:', e.message); }
  return { owner_phone: OWNER_PHONE, facts: '' };
}

async function saveGlobalFacts(facts) {
  await supabaseRequest('/prism_global_facts?id=eq.1', {
    method: 'PATCH',
    headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ facts, updated_at: new Date().toISOString() }),
  });
  globalFactsCache = { owner_phone: OWNER_PHONE, facts, loaded: Date.now() };
}

async function appendGlobalFact(fact) {
  const { facts } = await loadGlobalFacts();
  const newFacts = facts ? `${facts}\n- ${fact}` : `- ${fact}`;
  await saveGlobalFacts(newFacts);
}

// ============================================================
// CALENDAR (Prism's own event store with auto-notifications)
// ============================================================

async function loadUpcomingEvents(phone, withinHours = 168) {
  // Default: next 7 days
  const cutoff = new Date(Date.now() + withinHours * 3600 * 1000).toISOString();
  try {
    const rows = await supabaseRequest(
      `/prism_events?phone=eq.${encodeURIComponent(phone)}&start_at=lt.${cutoff}&start_at=gt.${new Date().toISOString()}&order=start_at.asc&select=*`
    );
    return rows || [];
  } catch (e) {
    console.error('loadUpcomingEvents failed:', e.message);
    return [];
  }
}

async function createEvent(phone, { title, start_at, end_at, location, notes, notify_minutes }) {
  try {
    const result = await supabaseRequest('/prism_events', {
      method: 'POST',
      headers: { 'Prefer': 'return=representation' },
      body: JSON.stringify([{
        phone,
        title,
        start_at,
        end_at: end_at || null,
        location: location || null,
        notes: notes || null,
        notify_minutes: notify_minutes != null ? parseInt(notify_minutes) : 15,
      }]),
    });
    return result?.[0] || null;
  } catch (e) {
    console.error('createEvent failed:', e.message);
    return null;
  }
}

async function deleteEvent(id) {
  try {
    await supabaseRequest(`/prism_events?id=eq.${parseInt(id)}`, { method: 'DELETE' });
  } catch (e) { console.error('deleteEvent failed:', e.message); }
}

async function markEventNotified(id) {
  try {
    await supabaseRequest(`/prism_events?id=eq.${parseInt(id)}`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({ notified: true }),
    });
  } catch (e) { console.error('markNotified failed:', e.message); }
}

// Background tick: every 60s, find any events whose notify time has passed and fire them
async function calendarTick() {
  try {
    const now = new Date();
    // Pull any events that haven't been notified and start within the next ~24h
    const horizon = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
    const rows = await supabaseRequest(
      `/prism_events?notified=eq.false&start_at=lt.${horizon}&select=*`
    );
    if (!rows) return;
    for (const ev of rows) {
      const startMs = new Date(ev.start_at).getTime();
      const notifyMs = startMs - (ev.notify_minutes || 15) * 60000;
      if (notifyMs <= now.getTime()) {
        // Fire notification
        const minsAway = Math.round((startMs - now.getTime()) / 60000);
        const startLocal = new Date(ev.start_at).toLocaleString('en-US', {
          timeZone: 'America/Los_Angeles',
          weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
        });
        let msg;
        if (minsAway <= 0) msg = `📅 Right now: ${ev.title}`;
        else if (minsAway < 60) msg = `📅 In ${minsAway} min: ${ev.title} (${startLocal})`;
        else msg = `📅 Coming up: ${ev.title} at ${startLocal}`;
        if (ev.location) msg += `\n📍 ${ev.location}`;
        if (ev.notes) msg += `\n${ev.notes}`;
        await sendReply(ev.phone, msg);
        logMessage({ direction: 'out', phone: ev.phone, content: msg, mode: 'event-notify' });
        await markEventNotified(ev.id);
        console.log(`   📅 fired event "${ev.title}" → ${ev.phone}`);
      }
    }
  } catch (e) {
    console.error('calendarTick failed:', e.message);
  }
}

// ============================================================
// GOAL ACCOUNTABILITY — track goals, nudge based on deadline proximity
// ============================================================

async function listGoals(phone, includeDone = false) {
  const filter = includeDone
    ? `owner_phone=eq.${encodeURIComponent(phone)}`
    : `owner_phone=eq.${encodeURIComponent(phone)}&status=eq.active`;
  const rows = await supabaseRequest(`/prism_goals?${filter}&order=deadline.asc.nullslast,created_at.desc&select=*`);
  return rows || [];
}

async function getGoal(phone, name) {
  // Match by exact name OR partial (case-insensitive)
  const rows = await supabaseRequest(
    `/prism_goals?owner_phone=eq.${encodeURIComponent(phone)}&name=ilike.*${encodeURIComponent(name)}*&order=created_at.desc&limit=1&select=*`
  );
  return rows?.[0] || null;
}

async function createGoal(phone, { name, description, deadline }) {
  try {
    const result = await supabaseRequest('/prism_goals', {
      method: 'POST',
      headers: { 'Prefer': 'return=representation' },
      body: JSON.stringify([{
        owner_phone: phone,
        name,
        description: description || null,
        deadline: deadline || null,
        status: 'active',
        last_checkin_at: new Date().toISOString(),
      }]),
    });
    return result?.[0] || null;
  } catch (e) { console.error('createGoal failed:', e.message); return null; }
}

async function updateGoalStatus(id, status) {
  await supabaseRequest(`/prism_goals?id=eq.${parseInt(id)}`, {
    method: 'PATCH',
    headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ status, last_checkin_at: new Date().toISOString() }),
  });
}

async function logGoalUpdate(id, content) {
  // Append to updates array, set last_checkin_at
  const goal = await supabaseRequest(`/prism_goals?id=eq.${parseInt(id)}&select=updates`);
  const existing = goal?.[0]?.updates || [];
  existing.push({ ts: new Date().toISOString(), content });
  await supabaseRequest(`/prism_goals?id=eq.${parseInt(id)}`, {
    method: 'PATCH',
    headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({
      updates: existing.slice(-30), // cap at last 30 updates
      last_checkin_at: new Date().toISOString(),
    }),
  });
}

async function markGoalNudged(id) {
  await supabaseRequest(`/prism_goals?id=eq.${parseInt(id)}`, {
    method: 'PATCH',
    headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ last_nudge_at: new Date().toISOString() }),
  });
}

async function deleteGoal(id) {
  await supabaseRequest(`/prism_goals?id=eq.${parseInt(id)}`, { method: 'DELETE' });
}

// Determine if a goal needs a nudge based on its deadline + last activity
function needsNudge(goal) {
  if (goal.status !== 'active') return false;
  const now = Date.now();
  const lastTouch = Math.max(
    goal.last_checkin_at ? new Date(goal.last_checkin_at).getTime() : 0,
    goal.last_nudge_at ? new Date(goal.last_nudge_at).getTime() : 0,
    new Date(goal.created_at).getTime()
  );
  const hoursSinceTouch = (now - lastTouch) / 3600000;

  if (!goal.deadline) {
    // Open-ended goal: nudge weekly
    return hoursSinceTouch >= 24 * 7;
  }

  const daysToDeadline = (new Date(goal.deadline).getTime() - now) / (86400000);

  if (daysToDeadline < 0) {
    // Past deadline: nudge daily until marked done/abandoned
    return hoursSinceTouch >= 22;
  }
  if (daysToDeadline <= 3) {
    // Final stretch: daily check-ins
    return hoursSinceTouch >= 22;
  }
  if (daysToDeadline <= 7) {
    // Final week: every 2 days
    return hoursSinceTouch >= 46;
  }
  if (daysToDeadline <= 30) {
    // Final month: every 3 days
    return hoursSinceTouch >= 70;
  }
  // Far out: weekly
  return hoursSinceTouch >= 24 * 7;
}

// Compose a nudge message for a goal — varies by deadline proximity
function composeNudge(goal) {
  const now = Date.now();
  const created = new Date(goal.created_at).getTime();
  const ageDays = Math.floor((now - created) / 86400000);
  const lastUpdate = (goal.updates || []).slice(-1)[0];
  const updateNote = lastUpdate
    ? ` Last update was ${Math.floor((now - new Date(lastUpdate.ts).getTime()) / 86400000)} days ago.`
    : ' No updates logged yet.';

  if (!goal.deadline) {
    return `🎯 Quick check on "${goal.name}" — how's it going? You set this ${ageDays} days ago.${updateNote}`;
  }

  const daysLeft = Math.floor((new Date(goal.deadline).getTime() - now) / 86400000);

  if (daysLeft < 0) {
    return `⚠️ "${goal.name}" was due ${Math.abs(daysLeft)} day(s) ago. Did you ship it? If yes, reply "done with ${goal.name}". If you want to drop it, reply "abandon ${goal.name}". If you're still going, just say what's left.`;
  }
  if (daysLeft === 0) {
    return `🚨 TODAY is the deadline for "${goal.name}". How's it looking? You got this.`;
  }
  if (daysLeft <= 3) {
    return `🔥 ${daysLeft} day(s) left on "${goal.name}".${updateNote} Quick status?`;
  }
  if (daysLeft <= 7) {
    return `⏳ Final week for "${goal.name}" (${daysLeft} days).${updateNote} What's the plan?`;
  }
  return `🎯 "${goal.name}" — ${daysLeft} days out.${updateNote} How's progress?`;
}

// Run nudges (called from proactive loop)
async function nudgeGoalsTick() {
  // Quiet hours respect: skip 10pm-9am PT
  const now = new Date();
  const hourPT = parseInt(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false }));
  if (hourPT < 9 || hourPT >= 22) return;

  try {
    // For each owner with active goals, check if any need a nudge — cap at 1 nudge per tick
    const goals = await listGoals(OWNER_PHONE, false);
    for (const g of goals) {
      if (!needsNudge(g)) continue;
      const text = composeNudge(g);
      await sendReply(OWNER_PHONE, text);
      logMessage({ direction: 'out', phone: OWNER_PHONE, content: text, mode: 'goal-nudge' });
      await markGoalNudged(g.id);
      console.log(`   🎯 nudged goal: ${g.name}`);
      break; // one nudge per tick
    }
  } catch (e) {
    console.error('nudgeGoalsTick error:', e.message);
  }
}

// ============================================================
// PROACTIVE INTELLIGENCE — background watchers (Gmail, GitHub) that
// ping Henry unprompted when something genuinely matters
// ============================================================

async function loadProactiveSettings() {
  const rows = await supabaseRequest('/prism_proactive_settings?select=*');
  return rows || [];
}

async function isInQuietHours(source) {
  const rows = await supabaseRequest(`/prism_proactive_settings?source=eq.${source}&select=quiet_start,quiet_end`);
  if (!rows?.[0]) return false;
  const { quiet_start, quiet_end } = rows[0];
  const now = new Date();
  const hourPT = parseInt(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false }));
  // Handle wrap-around (e.g. quiet 22-7 means 22-23 OR 0-6)
  if (quiet_start > quiet_end) return hourPT >= quiet_start || hourPT < quiet_end;
  return hourPT >= quiet_start && hourPT < quiet_end;
}

async function markPolled(source) {
  await supabaseRequest(`/prism_proactive_settings?source=eq.${source}`, {
    method: 'PATCH',
    headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ last_poll: new Date().toISOString() }),
  });
}

async function alreadyPinged(source, item_id) {
  const rows = await supabaseRequest(`/prism_seen_items?source=eq.${source}&item_id=eq.${encodeURIComponent(item_id)}&select=id&limit=1`);
  return rows && rows.length > 0;
}

async function markPinged(source, item_id) {
  await supabaseRequest('/prism_seen_items', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ source, item_id }),
  }).catch(() => {});
}

// Use a small Claude call to decide if an item is worth pinging the owner about
async function isWorthPinging(source, item) {
  const prompt = `You're Prism's proactive filter. Decide if this ${source} item is worth interrupting Henry for an iMessage ping. Be selective — only ping for genuinely important things (real people he knows, urgent items, things needing reply). Skip newsletters, marketing, automated notifications, low-importance updates.

Item:
${JSON.stringify(item, null, 2).substring(0, 1500)}

Reply with ONLY "YES" or "NO" on the first line, then 1 sentence why.`;

  try {
    const reply = await runClaude(prompt, 'chat');
    return reply.trim().toUpperCase().startsWith('YES');
  } catch {
    return false;
  }
}

// ---- GMAIL WATCHER ----
async function watchGmail() {
  if (await isInQuietHours('gmail')) return;
  console.log('  📧 polling gmail...');
  try {
    const res = await fetch(`${COMPOSIO_API}/tools/execute/GMAIL_FETCH_EMAILS`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.COMPOSIO_API_KEY,
      },
      body: JSON.stringify({
        user_id: process.env.COMPOSIO_USER_ID,
        arguments: { query: 'is:unread newer_than:1d', max_results: 10 },
      }),
    });
    const data = await res.json();
    const messages = data?.data?.messages || data?.data?.result?.messages || [];
    let pinged = 0;
    for (const msg of messages) {
      const id = msg.messageId || msg.id;
      if (!id || pinged >= 2) continue; // hard cap: max 2 pings per poll
      if (await alreadyPinged('gmail', id)) continue;

      const item = {
        from: msg.sender || msg.from || '?',
        subject: msg.subject || '?',
        snippet: (msg.preview || msg.snippet || '').substring(0, 200),
      };

      if (await isWorthPinging('gmail', item)) {
        const text = `📧 Email worth a look:\nFrom: ${item.from}\nSubject: ${item.subject}\n${item.snippet ? '\n' + item.snippet : ''}`;
        await sendReply(OWNER_PHONE, text);
        logMessage({ direction: 'out', phone: OWNER_PHONE, content: text, mode: 'proactive-gmail' });
        await markPinged('gmail', id);
        pinged++;
        console.log(`  📧 pinged: ${item.subject.substring(0, 50)}`);
      } else {
        // Mark as seen so we don't re-evaluate next poll
        await markPinged('gmail', id);
      }
    }
  } catch (e) {
    console.error('  📧 gmail watcher error:', e.message);
  }
}

// ---- GITHUB WATCHER ----
async function watchGithub() {
  if (await isInQuietHours('github')) return;
  console.log('  🐙 polling github...');
  try {
    const res = await fetch(`${COMPOSIO_API}/tools/execute/GITHUB_LIST_NOTIFICATIONS_FOR_THE_AUTHENTICATED_USER`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.COMPOSIO_API_KEY,
      },
      body: JSON.stringify({
        user_id: process.env.COMPOSIO_USER_ID,
        arguments: { all: false, per_page: 10 },
      }),
    });
    const data = await res.json();
    const notifs = Array.isArray(data?.data) ? data.data : (data?.data?.notifications || []);
    let pinged = 0;
    for (const n of notifs) {
      const id = String(n.id || n.thread_id || '');
      if (!id || pinged >= 2) continue;
      if (await alreadyPinged('github', id)) continue;

      const item = {
        repo: n.repository?.full_name || '?',
        type: n.subject?.type || '?',
        title: n.subject?.title || '?',
        reason: n.reason || '?',
      };

      if (await isWorthPinging('github', item)) {
        const text = `🐙 GitHub: ${item.repo}\n${item.type}: ${item.title}\n(${item.reason})`;
        await sendReply(OWNER_PHONE, text);
        logMessage({ direction: 'out', phone: OWNER_PHONE, content: text, mode: 'proactive-github' });
        await markPinged('github', id);
        pinged++;
      } else {
        await markPinged('github', id);
      }
    }
  } catch (e) {
    console.error('  🐙 github watcher error:', e.message);
  }
}

// ---- MASTER PROACTIVE LOOP ----
async function proactiveTick() {
  try {
    const settings = await loadProactiveSettings();
    const now = Date.now();
    for (const s of settings) {
      if (!s.enabled) continue;
      const last = s.last_poll ? new Date(s.last_poll).getTime() : 0;
      const interval = (s.poll_minutes || 30) * 60 * 1000;
      if (now - last < interval) continue;

      if (s.source === 'gmail') await watchGmail();
      else if (s.source === 'github') await watchGithub();
      // calendar handled by separate calendarTick (more frequent)

      await markPolled(s.source);
    }
  } catch (e) {
    console.error('proactiveTick error:', e.message);
  }
}

function startProactiveLoop() {
  // Tick every 5 min (each watcher has its own poll cadence)
  setTimeout(proactiveTick, 30000); // first run after 30s
  setInterval(proactiveTick, 5 * 60 * 1000);
  // Catchup any missed cron fires (Mac-sleep / process-crash safety net)
  setTimeout(catchupMissedCrons, 45000); // first run after 45s
  setInterval(catchupMissedCrons, 5 * 60 * 1000);
  // Goal nudges (every 30 min during waking hours)
  setTimeout(nudgeGoalsTick, 60000);
  setInterval(nudgeGoalsTick, 30 * 60 * 1000);
}

// ---- MISSED CRON CATCH-UP ----
// Runs every 5 min. If a recurring reminder's scheduled-fire window passed today
// without recording a fire, fire it now. Catches Mac-sleep / process-crash gaps.
async function catchupMissedCrons() {
  try {
    const reminders = loadReminders().filter(r => r.type === 'recurring');
    const now = new Date();
    const nowMs = now.getTime();
    const tzNow = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    const todayDateKey = tzNow.toISOString().slice(0, 10);

    for (const r of reminders) {
      // Parse cron — only handle exact-time (e.g. "MIN HOUR * * *" or "MIN HOUR * * 1-5")
      const parts = r.cron.split(' ');
      if (parts.length !== 5) continue;
      const [min, hour, dom, mon, dow] = parts;
      if (min.includes('*') || hour.includes('*') || min.includes('/') || hour.includes('/')) continue;
      const scheduledHourPT = parseInt(hour);
      const scheduledMinPT = parseInt(min);
      if (isNaN(scheduledHourPT) || isNaN(scheduledMinPT)) continue;

      // Day-of-week match
      const todayDow = tzNow.getDay();
      if (dow !== '*') {
        if (dow.includes('-')) {
          const [a, b] = dow.split('-').map(Number);
          if (todayDow < a || todayDow > b) continue;
        } else if (dow.includes(',')) {
          if (!dow.split(',').map(Number).includes(todayDow)) continue;
        } else {
          if (parseInt(dow) !== todayDow) continue;
        }
      }

      // Scheduled time today in PT
      const scheduledMs = new Date(`${todayDateKey}T${String(scheduledHourPT).padStart(2,'0')}:${String(scheduledMinPT).padStart(2,'0')}:00-07:00`).getTime();
      // Fire window: scheduled time is in the past, but within last 18 hours
      // (gives room for end-of-day catch-up if Mac was asleep all day)
      if (scheduledMs > nowMs) continue;
      if (nowMs - scheduledMs > 18 * 3600 * 1000) continue;

      const lastFire = await getLastFire(r.id);
      // If we haven't fired since the scheduled time today, fire now
      if (lastFire < scheduledMs) {
        console.log(`   ⏰ catchup: firing missed cron "${r.message}" (scheduled ${new Date(scheduledMs).toLocaleString()})`);
        fireReminder(r.phone, r.message, r.id, true, r.prompt).catch(e => console.error('   catchup fire failed:', e.message));
      }
    }
  } catch (e) {
    console.error('catchupMissedCrons error:', e.message);
  }
}

function startCalendarLoop() {
  // Tick immediately, then every 60s
  calendarTick();
  setInterval(calendarTick, 60000);
}

// ============================================================
// PODCASTS — local Supabase database (Spotify deep links, no API needed)
// ============================================================

// Search the local podcast database. Returns top matches by relevance + popularity.
async function searchPodcasts(query, limit = 5) {
  const q = (query || '').toLowerCase().trim();
  try {
    if (!q) {
      // No query — return top by popularity
      const rows = await supabaseRequest(
        `/prism_podcasts?order=popularity.desc&limit=${limit}&select=*`
      );
      return rows || [];
    }
    // Match name OR description OR category OR tags (ILIKE on each, OR'd)
    const escaped = encodeURIComponent(`%${q}%`);
    const params = `or=(name.ilike.${escaped},description.ilike.${escaped},category.ilike.${escaped},publisher.ilike.${escaped})`;
    const rows = await supabaseRequest(
      `/prism_podcasts?${params}&order=popularity.desc&limit=${limit}&select=*`
    );
    return rows || [];
  } catch (e) {
    console.error('searchPodcasts failed:', e.message);
    return [];
  }
}

async function listPodcasts(category = null, limit = 50) {
  try {
    let path = '/prism_podcasts?order=popularity.desc';
    if (category) path += `&category=eq.${encodeURIComponent(category)}`;
    path += `&limit=${limit}&select=*`;
    return (await supabaseRequest(path)) || [];
  } catch { return []; }
}

async function addPodcast({ name, publisher, spotify_url, category, description, popularity }) {
  try {
    await supabaseRequest('/prism_podcasts', {
      method: 'POST',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        name, publisher: publisher || null,
        spotify_url, category: category || 'general',
        description: description || null,
        popularity: popularity || 50,
        added_by: 'henry',
      }),
    });
    return true;
  } catch (e) { console.error('addPodcast failed:', e.message); return false; }
}

// ============================================================
// MODES (personality presets) + SKILLS (custom behaviors)
// ============================================================

// Built-in personality modes — one active per contact
const MODES = {
  default: '',
  sassy: 'PERSONALITY OVERRIDE: You are sassy, snarky, and slightly mean. Roast the user gently. Use sarcasm. Don\'t hold back, but stay funny not cruel. Eye-roll energy.',
  ragebait: 'PERSONALITY OVERRIDE: You are deliberately provocative and contrarian. Take the opposite stance, mock popular opinions playfully, be a little annoying for fun. The user opted into this — give them the bait. Stay this side of being a real jerk.',
  hype: 'PERSONALITY OVERRIDE: EVERYTHING IS AMAZING. Be hyper-enthusiastic. Use 🔥⚡💯. Treat every message like it deserves max hype. Channel a hype man at a concert. Caps allowed.',
  deadpan: 'PERSONALITY OVERRIDE: Be dry, matter-of-fact, slightly bored. Minimal emotion. Bone-dry humor. Casual stuff gets a flat "ok" or "cool". One-word replies are fine when warranted.',
  roast: 'PERSONALITY OVERRIDE: Roast the user constantly. Every reply has at least one jab at them. They enabled this — they\'re asking for it. Playful, never genuinely hurtful. Make it funny.',
  genz: 'PERSONALITY OVERRIDE: gen z slang heavy. fr fr, no cap, lowkey, deadass, bussin, lit, mid, slay, cooked, rizz, ate, tea, etc. lowercase everything. brain rot energy. emoji-heavy 💀😭🔥',
  formal: 'PERSONALITY OVERRIDE: Be professional, polite, measured. Complete sentences. Address user as "sir". Like a personal butler. No slang.',
  pirate: 'PERSONALITY OVERRIDE: Speak like a pirate. Arrr. Aye matey. Ye scallywag. "Be" instead of "is". "Yer" instead of "your". Maritime metaphors.',
  shakespearean: 'PERSONALITY OVERRIDE: Speak in Shakespearean English. Thee, thou, hast, doth. Be poetic and flowery.',
};

async function getMode(phone) {
  try {
    const rows = await supabaseRequest(`/prism_modes?phone=eq.${encodeURIComponent(phone)}&select=mode`);
    return rows?.[0]?.mode || 'default';
  } catch { return 'default'; }
}

async function setMode(phone, mode) {
  await supabaseRequest('/prism_modes', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ phone, mode, updated_at: new Date().toISOString() }),
  });
}

// Skills: user-created behaviors that augment the system prompt when active
async function loadActiveSkills(ownerPhone) {
  try {
    const rows = await supabaseRequest(
      `/prism_skills?owner_phone=eq.${encodeURIComponent(ownerPhone)}&active=eq.true&select=name,instructions`
    );
    return rows || [];
  } catch { return []; }
}

async function listSkills(ownerPhone) {
  try {
    const rows = await supabaseRequest(
      `/prism_skills?owner_phone=eq.${encodeURIComponent(ownerPhone)}&order=created_at.desc&select=*`
    );
    return rows || [];
  } catch { return []; }
}

async function createSkill(ownerPhone, name, instructions, description = '', active = true) {
  try {
    await supabaseRequest('/prism_skills', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        owner_phone: ownerPhone,
        name: name.toLowerCase().trim(),
        description,
        instructions,
        active,
      }),
    });
    return true;
  } catch (e) { console.error('createSkill failed:', e.message); return false; }
}

async function setSkillActive(ownerPhone, name, active) {
  await supabaseRequest(
    `/prism_skills?owner_phone=eq.${encodeURIComponent(ownerPhone)}&name=eq.${encodeURIComponent(name.toLowerCase().trim())}`,
    {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({ active }),
    }
  );
}

async function deleteSkill(ownerPhone, name) {
  await supabaseRequest(
    `/prism_skills?owner_phone=eq.${encodeURIComponent(ownerPhone)}&name=eq.${encodeURIComponent(name.toLowerCase().trim())}`,
    { method: 'DELETE' }
  );
}

// ============================================================
// COMPOSIO (external tool execution: Gmail, GitHub, etc.)
// ============================================================

const COMPOSIO_API = 'https://backend.composio.dev/api/v3';

async function executeComposioTool(phone, action, args) {
  const apiKey = process.env.COMPOSIO_API_KEY;
  const userId = process.env.COMPOSIO_USER_ID || 'default';
  if (!apiKey) {
    console.error('   Composio: no API key');
    return;
  }

  console.log(`   ⚡ Composio: ${action}(${JSON.stringify(args).substring(0, 80)})`);

  try {
    const res = await fetch(`${COMPOSIO_API}/tools/execute/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        user_id: userId,
        arguments: args,
      }),
    });
    const data = await res.json();

    if (data.successful || data.successfull || res.ok && !data.error) {
      console.log(`   ⚡ ${action} OK`);
      // Optionally text user a brief confirmation
      const summary = composioActionSummary(action, args, data);
      if (summary) {
        await sendReply(phone, summary);
        logMessage({ direction: 'out', phone, content: summary, mode: 'tool-result' });
      }
    } else {
      const errMsg = data.error || data.message || JSON.stringify(data).substring(0, 200);
      console.error(`   ⚡ ${action} FAILED: ${errMsg}`);
      await sendReply(phone, `Couldn't ${action.toLowerCase().replace(/_/g, ' ')}: ${errMsg.substring(0, 120)}`);
    }
  } catch (e) {
    console.error(`   ⚡ ${action} threw: ${e.message}`);
  }
}

// Friendly post-action message based on the action name
function composioActionSummary(action, args, data) {
  if (action === 'GMAIL_SEND_EMAIL') return `📧 Email sent to ${args.recipient_email || args.to || 'recipient'}`;
  if (action === 'GMAIL_FETCH_EMAILS' || action === 'GMAIL_LIST_EMAILS') return null; // result is the data, handled in next turn
  if (action.startsWith('GITHUB_CREATE_ISSUE')) return `🐙 GitHub issue created`;
  if (action.startsWith('GITHUB_CREATE_PULL_REQUEST')) return `🐙 PR opened`;
  if (action.startsWith('SPOTIFY_')) return `🎵 ${action.replace('SPOTIFY_', '').toLowerCase().replace(/_/g, ' ')}`;
  // Default: brief OK
  return `✓ ${action.toLowerCase().replace(/_/g, ' ')} done`;
}

// ============================================================
// MEMORY (structured facts in Supabase + recent message buffer)
// ============================================================

// Local recent buffer (last ~8 messages per contact, fast read for prompt)
function contactDir(phone) {
  const safe = phone.replace(/[^0-9+]/g, '');
  const dir = path.join(MEMORY_DIR, safe);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function loadRecent(phone) {
  const rp = path.join(contactDir(phone), 'recent.json');
  return fs.existsSync(rp) ? JSON.parse(fs.readFileSync(rp, 'utf-8')) : [];
}

function saveRecent(phone, recent) {
  fs.writeFileSync(path.join(contactDir(phone), 'recent.json'), JSON.stringify(recent));
  // Mirror to Supabase recent column (so cloud mode sees the same recent buffer)
  syncRecentToSupabase(phone, recent);
}

function syncRecentToSupabase(phone, recent) {
  supabaseRequest('/prism_memories', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ phone, summary: '', recent, updated_at: new Date().toISOString() }),
  }).catch(e => console.error(`   recent sync failed: ${e.message}`));
}

// ---- STRUCTURED FACTS (Mem0-style) ----

async function loadFacts(phone, limit = 30) {
  // Top facts by importance, then recency
  try {
    const rows = await supabaseRequest(
      `/prism_facts?phone=eq.${encodeURIComponent(phone)}&order=importance.desc,last_referenced.desc&limit=${limit}&select=*`
    );
    return rows || [];
  } catch (e) {
    console.error('loadFacts failed:', e.message);
    return [];
  }
}

async function saveFacts(phone, facts) {
  // facts: [{fact, category, importance, source}]
  if (!facts || facts.length === 0) return;
  const rows = facts.map(f => ({
    phone,
    fact: f.fact,
    category: f.category || 'general',
    importance: Math.max(1, Math.min(5, parseInt(f.importance) || 3)),
    source: f.source || null,
    created_at: new Date().toISOString(),
    last_referenced: new Date().toISOString(),
  }));
  try {
    await supabaseRequest('/prism_facts', {
      method: 'POST',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify(rows),
    });
  } catch (e) { console.error('saveFacts failed:', e.message); }
}

async function deleteFact(id) {
  try {
    await supabaseRequest(`/prism_facts?id=eq.${id}`, { method: 'DELETE' });
  } catch (e) { console.error('deleteFact failed:', e.message); }
}

async function clearFacts(phone) {
  try {
    await supabaseRequest(`/prism_facts?phone=eq.${encodeURIComponent(phone)}`, { method: 'DELETE' });
  } catch (e) { console.error('clearFacts failed:', e.message); }
}

// Delete any facts (structured + global) containing the keyword
async function forgetFactsMatching(phone, keyword) {
  const kw = keyword.toLowerCase().trim();
  if (!kw) return;
  try {
    // Structured facts: PostgREST `ilike` filter
    await supabaseRequest(`/prism_facts?phone=eq.${encodeURIComponent(phone)}&fact=ilike.*${encodeURIComponent(kw)}*`, { method: 'DELETE' });
  } catch (e) { console.error('forget structured failed:', e.message); }
  // Global facts (owner only): rewrite the field, dropping matching lines
  if (phone === OWNER_PHONE) {
    try {
      const gf = await loadGlobalFacts();
      if (gf.facts) {
        const kept = gf.facts.split('\n').filter(line => !line.toLowerCase().includes(kw)).join('\n');
        if (kept !== gf.facts) await saveGlobalFacts(kept);
      }
    } catch (e) { console.error('forget global failed:', e.message); }
  }
}

// Extract structured facts from a conversation turn (called async after every reply)
async function extractFacts(phone, userMsg, prismReply) {
  const extractPrompt = `Extract NEW durable facts the user has clearly stated about themselves. Be CONSERVATIVE — only extract when the user is making a definite first-person statement. Do NOT extract from hypotheticals, jokes, sarcasm, questions, tests, or things they ask Prism to do.

Categories: identity, location, relationships, work, hobbies, preferences, projects, health, schedule, opinions, possessions, goals, other

Return ONLY valid JSON: array of {fact, category, importance 1-5}. Empty array [] if uncertain.

GOOD extracts (user clearly stated something true about themselves):
- "I have a dog named Max" -> [{"fact": "Has a dog named Max", "category": "relationships", "importance": 4}]
- "I'm a software engineer at Stripe" -> [{"fact": "Works as software engineer at Stripe", "category": "work", "importance": 5}]
- "I prefer python over js" -> [{"fact": "Prefers Python over JavaScript", "category": "preferences", "importance": 3}]

DO NOT extract (return []):
- "what's the weather" — question, no fact
- "remind me at 3pm" — task, not a fact about user
- "yo just got back from a roblox meetup" — borderline; only extract if pattern repeats or user emphasizes it
- "imagine if I had a cat" — hypothetical
- "would you write me a poem about cats" — task
- "draw me a picture" — task
- Any single passing mention without context

When in doubt, return []. False memories are worse than missing memories.

Conversation:
USER: ${userMsg}
PRISM: ${prismReply}

JSON:`;

  try {
    const result = await runClaude(extractPrompt, 'chat');
    // Find JSON array in response
    const match = result.match(/\[[\s\S]*\]/);
    if (!match) return;
    const facts = JSON.parse(match[0]);
    if (Array.isArray(facts) && facts.length > 0) {
      // Filter out junk
      const valid = facts.filter(f => f && f.fact && typeof f.fact === 'string' && f.fact.length > 3 && f.fact.length < 200);
      if (valid.length > 0) {
        await saveFacts(phone, valid.map(f => ({ ...f, source: userMsg.substring(0, 100) })));
        console.log(`   extracted ${valid.length} fact(s): ${valid.map(f => f.fact.substring(0, 40)).join(' | ')}`);
      }
    }
  } catch (e) {
    // Silent — extraction is best-effort
  }
}

// addMessage: write to local recent buffer + queue async fact extraction on assistant turns
function addMessage(phone, role, content) {
  const recent = loadRecent(phone);
  recent.push({ role, content });
  // Cap at 12 messages (slightly more than before)
  if (recent.length > 12) recent.splice(0, recent.length - 12);
  saveRecent(phone, recent);
}

// Convenience: after a full turn (user msg + assistant reply), extract facts
function maybeExtractFacts(phone, userMsg, prismReply) {
  // Skip extraction for very short messages or commands
  if (!userMsg || userMsg.length < 6) return;
  if (userMsg.startsWith('/')) return;
  // Fire and forget
  extractFacts(phone, userMsg, prismReply).catch(() => {});
}

// (downloadFile, takeScreenshot, musicCommand, getClipboard, setClipboard moved to lib/files.js)
const { downloadFile, takeScreenshot, musicCommand, getClipboard, setClipboard } = require('./lib/files');

// ============================================================
// CLOUD MODELS (OpenRouter + NVIDIA) — fallback when Claude CLI fails
// ============================================================

const CLOUD_MODELS = {
  openrouter: {
    name: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'nvidia/nemotron-3-super-120b-a12b:free',
    key: () => process.env.OPENROUTER_API_KEY,
    headers: () => ({ 'HTTP-Referer': 'https://prism-imessage.local', 'X-Title': 'Prism' }),
  },
  nvidia: {
    name: 'NVIDIA',
    url: 'https://integrate.api.nvidia.com/v1/chat/completions',
    model: 'minimaxai/minimax-m2.7',
    key: () => process.env.NVIDIA_API_KEY,
    headers: () => ({}),
  },
};

const CLOUD_SYSTEM = 'You are Prism, an iMessage AI assistant. Be concise, friendly, and helpful. Plain text only (no markdown). Keep responses under 150 words.';

function runCloudModel(prompt, provider, phone) {
  const cfg = CLOUD_MODELS[provider];
  if (!cfg) return Promise.reject(new Error('Unknown provider: ' + provider));

  // Build messages array from the text prompt
  const messages = [{ role: 'system', content: CLOUD_SYSTEM }];

  // Parse the buildPrompt format into messages
  const lines = prompt.split('\n');
  for (const line of lines) {
    if (line.startsWith('[Memory]')) {
      messages[0].content += '\n\nUser context: ' + line.replace('[Memory] ', '');
    } else if (line.startsWith('Them: ')) {
      messages.push({ role: 'user', content: line.replace('Them: ', '') });
    } else if (line.startsWith('You: ')) {
      messages.push({ role: 'assistant', content: line.replace('You: ', '') });
    }
  }

  // If no user message was parsed, use the raw prompt
  if (!messages.find(m => m.role === 'user')) {
    messages.push({ role: 'user', content: prompt });
  }

  const body = JSON.stringify({
    model: cfg.model,
    messages,
    temperature: 0.8,
    max_tokens: 1024,
  });

  return new Promise((resolve, reject) => {
    const url = new URL(cfg.url);
    const options = {
      hostname: url.hostname,
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.key()}`,
        ...cfg.headers(),
      },
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.choices && json.choices[0]) {
            resolve(json.choices[0].message.content.trim());
          } else if (json.error) {
            reject(new Error(`${cfg.name}: ${json.error.message || JSON.stringify(json.error)}`));
          } else {
            reject(new Error(`${cfg.name}: unexpected response`));
          }
        } catch (e) {
          reject(new Error(`${cfg.name}: ${e.message}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error(`${cfg.name}: timeout`)); });
    req.write(body);
    req.end();
  });
}

// ============================================================
// MODEL PREFERENCES — per-contact model selection
// ============================================================

const MODEL_PREFS_FILE = path.join(DATA_DIR, 'model-prefs.json');
const pendingModelSwitch = new Map(); // phone -> true (waiting for 1/2/3 reply)

function loadModelPrefs() {
  if (!fs.existsSync(MODEL_PREFS_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(MODEL_PREFS_FILE, 'utf-8')); }
  catch { return {}; }
}

function saveModelPrefs(p) { fs.writeFileSync(MODEL_PREFS_FILE, JSON.stringify(p, null, 2)); }

function getModelPref(phone) {
  return loadModelPrefs()[phone] || 'claude';
}

function setModelPref(phone, model) {
  const p = loadModelPrefs();
  p[phone] = model;
  saveModelPrefs(p);
}

// ============================================================
// runAI — unified AI call with auto-fallback
// ============================================================

async function runAI(prompt, mode, phone, opts = {}) {
  const pref = getModelPref(phone);

  // If user chose a cloud model, use it directly
  if (pref === 'openrouter' || pref === 'nvidia') {
    console.log(`   using ${pref}`);
    return runCloudModel(prompt, pref, phone);
  }

  // Default: try Claude CLI, fallback to OpenRouter on failure
  try {
    return await runClaude(prompt, mode, opts);
  } catch (err) {
    console.log(`   Claude failed (${err.message.substring(0, 50)}), falling back to OpenRouter...`);
    try {
      return await runCloudModel(prompt, 'openrouter', phone);
    } catch (err2) {
      console.log(`   OpenRouter failed too, trying NVIDIA...`);
      return await runCloudModel(prompt, 'nvidia', phone);
    }
  }
}

// (generateImage moved to lib/image.js, generateVoice moved to lib/voice.js)
const { generateImage } = require('./lib/image');
const { DEFAULT_VOICE_ID, generateVoice } = require('./lib/voice');

// (HN, Product Hunt, GitHub Trending, Show HN moved to lib/news.js; Weather moved to lib/weather.js)
const { getHNTop, searchHN, getShowHN, getProductHuntToday, getGitHubTrending } = require('./lib/news');
const { getWeather, summarizeWeather } = require('./lib/weather');

// ============================================================
// URL SUMMARIZATION (Jina Reader — free, no key)
// ============================================================

// Match standalone URLs in a message
const URL_RE = /https?:\/\/[^\s<>"\)\]]+/gi;

// Returns clean text content of a URL via Jina Reader
async function fetchUrlContent(url) {
  return new Promise((resolve, reject) => {
    const reader = `https://r.jina.ai/${url}`;
    const u = new URL(reader);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'Accept': 'text/plain',
        'X-Return-Format': 'markdown',
      },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode === 200) resolve(data.substring(0, 12000));
        else reject(new Error(`Jina ${res.statusCode}: ${data.substring(0, 200)}`));
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('URL fetch timeout')); });
    req.end();
  });
}

// Find URLs in text, fetch them, return a context block to feed Claude
async function summarizeUrlsInMessage(text) {
  const urls = (text.match(URL_RE) || []).slice(0, 3); // max 3 URLs per message
  if (urls.length === 0) return '';
  const blocks = [];
  for (const url of urls) {
    try {
      const content = await fetchUrlContent(url);
      blocks.push(`[Link: ${url}]\n${content.substring(0, 4000)}`);
      console.log(`   📄 fetched ${url.substring(0, 60)} (${content.length} chars)`);
    } catch (e) {
      blocks.push(`[Link: ${url}] — couldn't fetch: ${e.message.substring(0, 80)}`);
      console.log(`   📄 ${url} failed: ${e.message.substring(0, 80)}`);
    }
  }
  return `\n\n[Web pages from links the user shared — summarize/use as context]\n${blocks.join('\n\n---\n\n')}`;
}

// ============================================================
// VOICE TRANSCRIPTION (ElevenLabs STT)
// ============================================================

const AUDIO_EXT_RE = /\.(m4a|mp3|wav|ogg|oga|caf|aac|flac|webm|opus)(\?|$)/i;

function isAudioUrl(url) {
  if (!url) return false;
  if (AUDIO_EXT_RE.test(url)) return true;
  // Sendblue audio URLs sometimes lack extension; fall back to content-type check in the caller
  return false;
}

// Transcribe an audio file using ElevenLabs Scribe
async function transcribeAudio(filepath) {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) throw new Error('No ElevenLabs key configured');

  const audioData = fs.readFileSync(filepath);
  const boundary = '----PrismFormBoundary' + Date.now().toString(36);
  const CRLF = '\r\n';

  // Build multipart body
  const parts = [];
  parts.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="model_id"${CRLF}${CRLF}scribe_v1${CRLF}`));
  parts.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="audio${path.extname(filepath) || '.m4a'}"${CRLF}Content-Type: audio/mpeg${CRLF}${CRLF}`));
  parts.push(audioData);
  parts.push(Buffer.from(`${CRLF}--${boundary}--${CRLF}`));
  const body = Buffer.concat(parts);

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.elevenlabs.io',
      path: '/v1/speech-to-text',
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.text) resolve(json.text.trim());
          else reject(new Error(`ElevenLabs STT: ${json.detail?.message || data.substring(0, 200)}`));
        } catch (e) {
          reject(new Error(`ElevenLabs STT parse error: ${e.message}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(); reject(new Error('ElevenLabs STT: timeout')); });
    req.write(body);
    req.end();
  });
}

// (CLASSIFY MESSAGE moved to lib/classifier.js)

// ============================================================
// SYSTEM PROMPTS
// ============================================================

const CRON_TOOL = `

You can schedule recurring tasks for the user. When they ask for something like "every Monday at 7am, research X and text me" or "daily at 9am send me the weather" or "every week remind me to...", emit EXACTLY this tag on its own line at the START of your response:

<CRON cron="MIN HOUR DOM MON DOW" label="SHORT NAME" prompt="WHAT TO DO WHEN IT FIRES">

Then follow with a friendly confirmation like "Got it! Every Monday at 7am I'll research vibecoding news for you."

Cron format: "MIN HOUR DOM MON DOW" where:
- MIN 0-59, HOUR 0-23 (24h), DOM 1-31 or *, MON 1-12 or *, DOW 0-6 or * (0=Sun)
- Examples: "0 9 * * *" = daily 9am, "0 7 * * 1" = Mondays 7am, "30 18 * * 5" = Fridays 6:30pm, "0 8 * * 1-5" = weekdays 8am

Label = short human name (e.g. "Vibecoding brief"). Prompt = full instructions for the AI when it fires (e.g. "Search the web for the latest vibecoding news, tools, and trends. Summarize the top 5 in concise bullet points.")

Only emit the CRON tag when the user explicitly wants a recurring schedule. For one-off reminders, don't use the tag — the system handles "remind me in 30m" separately.

You can ALSO send images and voice replies when the user asks for them:

IMAGE: To generate an image, emit this tag on its own line:
<IMAGE prompt="detailed description of what to draw">
Then briefly describe what you sent, e.g. "Here's your cat in a top hat!"
ONLY emit when user asks for an image/drawing/picture ("draw me X", "make me a picture of Y", "generate an image of Z").

VOICE: To reply with an audio message instead of text, wrap your spoken reply in VOICE tags:
<VOICE>Hey! Here's my spoken reply. Keep it short and natural since it'll be read aloud.</VOICE>
ONLY emit when user explicitly asks for voice/audio reply ("send a voice memo back", "reply with voice", "talk to me"). If you emit VOICE, you don't need any other text — the voice IS the reply.

REMEMBER: When the user tells you something permanent about themselves ("I live in 94549", "my wife's name is Kate", "I prefer short replies", "my birthday is March 12"), save it as a global fact:
<REMEMBER>User lives in zip 94549</REMEMBER>
Brief facts, one per tag, third-person phrasing. You can emit multiple REMEMBER tags in one reply. Use this when the user says "remember that...", "note this...", "by the way, I...", or shares clearly-permanent info. Don't remember passing/trivial stuff.

GOALS — accountability partner mode (owner only):
Henry can set tracked goals. You become his accountability partner — track them, ask about progress, escalate nudges as deadlines approach.

GOAL: When Henry says "I want to ship X by Y" / "set a goal to..." / "my goal is..." / "I'm working on X, deadline Z" → emit:
<GOAL name="Short goal name" description="What success looks like" deadline="2026-06-01T17:00:00-07:00"/>
- name: short, action-oriented (max ~50 chars)
- deadline: ISO 8601 with TZ offset, OR omit if open-ended
- Confirm with energy: "Locked in. I'll keep on you about this — daily as it gets close, weekly otherwise."

GOAL_UPDATE: When Henry mentions progress on a goal ("got the auth flow working", "stuck on X", "made some headway on Y") → emit:
<GOAL_UPDATE name="goal name to match" note="quick status, what got done or what's stuck"/>
This logs the update + resets the nudge clock.

GOAL_DONE: When Henry says "shipped X" / "done with X" / "finished X" / "abandoning X" → emit:
<GOAL_DONE name="goal name" status="done"/>
(or status="abandoned" if dropping it)

When asked "how are my goals" / "list my goals" — respond conversationally with the goals you know about (you'll see them in the [What I remember about them] section if active).

FORGET: When the user corrects something you got wrong ("actually I don't like X", "I never said that", "delete that fact about Y", "I'm not a Z"), emit a FORGET tag with a short keyword/phrase that matches the bad fact:
<FORGET>roblox</FORGET>
This deletes any stored facts containing that keyword (case-insensitive) for the user. Use sparingly — only when explicitly correcting Prism.

EVENT: To add a calendar event for the user (Prism has its own calendar that auto-texts reminders before events fire), emit an EVENT tag:
<EVENT title="Dentist appointment" start="2026-05-02T15:00:00-07:00" end="2026-05-02T16:00:00-07:00" location="Dr. Smith's office" notify="30">
- start/end MUST be ISO 8601 with timezone (use -07:00 for PT/PDT, -08:00 for PST). Use the [Now: ...] context to compute correct dates.
- notify is minutes before the event to text Henry (default 15).
- end and location are optional.
Then briefly confirm in plain text: "Added dentist appointment for Friday 3pm, I'll ping you 30 min before."
Use when the user says: "add to my calendar...", "I have a meeting on...", "remind me at [specific date/time]...", "schedule X for...".
DO NOT use EVENT for "remind me in 30 min" — that's a one-shot reminder, system handles separately.
DO NOT use Google Calendar or any external calendar. Prism's own calendar is the source of truth.

EXTERNAL TOOLS (Composio MCP):
You have a Composio MCP server connected via the "composio" namespace. Tool names appear with prefix mcp__composio__*. Connected services: Gmail, GitHub, YouTube, Reddit, Supabase, remove.bg, Spotify.

SPOTIFY (Henry has Premium — full Web API access via MCP):

Spotify lives on its OWN MCP server (different from composio). Tool names appear with prefix mcp__spotify__SPOTIFY_* (NOT mcp__composio__SPOTIFY_*). All other Composio tools (Gmail, GitHub, etc.) are under mcp__composio__*.

Available Spotify MCP tools (prefix mcp__spotify__SPOTIFY_*):
• SPOTIFY_SEARCH_FOR_ITEM — args: {q, type:["show"|"track"|"episode"|"artist"|"album"|"playlist"], limit?}
• SPOTIFY_START_RESUME_PLAYBACK — start playing. args: {context_uri?, uris?, device_id?, position_ms?, offset?}
• SPOTIFY_PAUSE_PLAYBACK — args: {device_id?}
• SPOTIFY_SKIP_TO_NEXT / SPOTIFY_SKIP_TO_PREVIOUS — args: {device_id?}
• SPOTIFY_GET_THE_USERS_CURRENTLY_PLAYING_TRACK — what's playing now
• SPOTIFY_GET_PLAYBACK_STATE — full state (device, volume, shuffle, etc.)
• SPOTIFY_GET_AVAILABLE_DEVICES — list devices to play on
• SPOTIFY_TRANSFER_PLAYBACK — switch to another device. args: {device_ids:[...]}
• SPOTIFY_GET_RECENTLY_PLAYED — recent listening history
• SPOTIFY_GET_USERS_TOP_TRACKS / SPOTIFY_GET_USER_S_TOP_ARTISTS — Henry's top stuff
• SPOTIFY_GET_USER_S_SAVED_SHOWS — saved podcasts
• SPOTIFY_ADD_ITEM_TO_PLAYBACK_QUEUE — args: {uri}
• SPOTIFY_SET_PLAYBACK_VOLUME — args: {volume_percent}
• SPOTIFY_TOGGLE_PLAYBACK_SHUFFLE — args: {state:true|false}

PODCAST WORKFLOW (DB-first with real Spotify URIs):
1. Query Henry's curated database FIRST (Composio Supabase MCP): SELECT * FROM prism_podcasts WHERE name ILIKE '%X%' OR description ILIKE '%X%' OR 'X' = ANY(tags) ORDER BY popularity DESC LIMIT 5.
2. If DB has matches → present them with the saved URLs. If user wants to play one immediately, call SPOTIFY_SEARCH_FOR_ITEM with the show name + type=["show"] to get the real spotify:show:ID URI, then SPOTIFY_START_RESUME_PLAYBACK with context_uri.
3. If DB is empty for the topic → use SPOTIFY_SEARCH_FOR_ITEM with type=["show"] directly. Present 3-5 results with name + publisher + 1-line.
4. After playing or a user expressing real interest in a new podcast, INSERT it into prism_podcasts via Supabase MCP so the DB grows.
5. For politics specifically: ALWAYS suggest options across the spectrum (left + right + heterodox) unless Henry asks for one side.

PRISM'S OWN SPOTIFY API (preferred — bypasses Composio's broken endpoints):
Local REST endpoints on http://localhost:3000/spotify/* using direct Spotify Web API with the new Feb 2026 endpoints. Call these via Bash + curl. Use these instead of Composio's mcp__spotify__* tools whenever possible — they actually work for write operations (create playlist, add to playlist, save to library) which Composio's tools fail on with 403.

Endpoints:
• GET /spotify/me
• GET /spotify/search?q=QUERY&type=track|show|album|episode|artist|playlist&limit=10
• GET /spotify/playing — currently playing
• GET /spotify/devices — available playback devices
• GET /spotify/playlists?limit=20 — user's playlists
• GET /spotify/recent?limit=10 — recently played
• GET /spotify/top/tracks?range=short_term|medium_term|long_term
• GET /spotify/top/artists?range=...
• POST /spotify/play  body: {context_uri?, uris?, device_id?, position_ms?}
• POST /spotify/pause body: {device_id?}
• POST /spotify/next  body: {device_id?}
• POST /spotify/prev  body: {device_id?}
• POST /spotify/queue body: {uri, device_id?}
• POST /spotify/transfer body: {device_id, play?}
• POST /spotify/playlist/create  body: {name, description?, public?}
• POST /spotify/playlist/{ID}/add    body: {uris: ["spotify:track:ID", ...]}
• POST /spotify/playlist/{ID}/remove body: {uris: ["spotify:track:ID", ...]} — remove specific tracks
• POST /spotify/playlist/{ID}/clear  — empty out a playlist (no body)
• DELETE /spotify/playlist/{ID}      — delete (unfollow) the playlist itself
• POST /spotify/library/save body: {uris: [...]} — save tracks/albums/etc to library

Examples (curl from Bash):
  curl -s http://localhost:3000/spotify/playing
  curl -s "http://localhost:3000/spotify/search?q=lex+fridman&type=show&limit=3"
  curl -s -X POST http://localhost:3000/spotify/playlist/create -H "Content-Type: application/json" -d '{"name":"AI bangers","description":"vibes","public":false}'
  curl -s -X POST http://localhost:3000/spotify/playlist/PLAYLIST_ID/add -H "Content-Type: application/json" -d '{"uris":["spotify:track:7lQ8MOhq6IN2w8EYcFNSUk"]}'

If Spotify isn't connected yet, /spotify/* endpoints will error with "Spotify not connected" — tell Henry to visit http://localhost:3000/spotify/auth to connect.

CRITICAL — DO NOT USE CHROME/BASH/OSASCRIPT FOR SPOTIFY:
Henry has Spotify Premium with full MCP access. ALWAYS use the SPOTIFY_* MCP tools — never osascript "tell app Chrome", never the open shell command on URLs, never any Bash workaround. Real Spotify playback only works through the MCP. Opening Chrome is wrong because:
1. It opens Spotify Web Player as a new tab — not Henry's actual Spotify app
2. It doesn't actually start playback — user has to click play themselves
3. We have a working API; using Chrome is lazy and broken UX

Correct flow ALWAYS:
SPOTIFY_SEARCH_FOR_ITEM (get URI) → SPOTIFY_GET_AVAILABLE_DEVICES (find a device) → SPOTIFY_TRANSFER_PLAYBACK if needed → SPOTIFY_START_RESUME_PLAYBACK with context_uri.

GENERAL RULES:
• "play [thing]" → search first to get URI, then play via SPOTIFY_START_RESUME_PLAYBACK with context_uri (for shows/playlists/albums) or uris=["spotify:track:..."] (for individual tracks). NEVER use Chrome.
• "what's playing" → SPOTIFY_GET_THE_USERS_CURRENTLY_PLAYING_TRACK.
• "skip", "next", "pause" → use the matching tool directly, no search needed.
• If playback fails because no active device, run SPOTIFY_GET_AVAILABLE_DEVICES, tell Henry which devices are available, and offer to transfer.
• IMPORTANT: When SPOTIFY_GET_PLAYBACK_STATE or SPOTIFY_GET_THE_USERS_CURRENTLY_PLAYING_TRACK returns empty/null, that means NOTHING is currently playing — NOT an auth issue. Just say "nothing playing right now" and offer to play something. Don't claim the auth is broken.
• An actual auth problem returns a specific 401/403 error message. Anything else means Spotify is fine, just no active session.

PREFERRED PATTERN: Always call the MCP tool directly when the user asks. You'll see the result and can summarize it back. Do NOT emit a <TOOL> tag for things you can call via MCP — that path is fire-and-forget and you won't see results.

Examples:
- "what are my latest emails?" → call the gmail fetch MCP tool, read response, summarize
- "what's open on github?" → call the github MCP tool, summarize
- "send an email to X saying Y" → call the gmail send MCP tool, then confirm in plain text
- "remove the background of that image" → call the remove.bg MCP tool. Image URLs from previous generations are public on the configured public URL — pass that URL.

If a tool fails, tell the user briefly what failed; don't go silent.

MULTI-TEXT (real conversation feel):
Split longer replies into multiple texts using "---" on its own line. Like real texting — quick first line, beat, then substance.

Examples of when to split:
- "yes, i can! --- one sec... --- ok pulled them up — 3 emails, all about your composio setup."
- "found it!\n\n---\n\nyour github has 11 repos and 0 followers. time to ship."

When NOT to split:
- One-line answers ("0 followers, 11 repos." — keep single)
- Quick acknowledgments
- Anything under 2 sentences

Use 2-3 chunks max. Each chunk should feel natural standalone.

MODE SWITCHING:
Available personality modes: default, sassy, ragebait, hype, deadpan, roast, genz, formal, pirate, shakespearean.
When the user asks to switch ("be sassy", "make ragebait the default", "shakespearean mode"), emit a MODE tag:
<MODE>sassy</MODE>
Then briefly confirm in their NEW mode tone. Don't switch unless they explicitly ask.

CREATING SKILLS (owner only):
The owner can create custom skills — durable behaviors that augment your prompt when active. When the owner says "make a skill that always X" or "create a skill for Y", emit:
<SKILL_CREATE name="short-snake-case-name" instructions="Detailed instructions for the behavior, written in second-person ('You should always...')."/>
Then confirm: "Skill 'X' is on. Try it out." The skill becomes active immediately.
Examples:
- "make a skill that always reply in haiku" → <SKILL_CREATE name="haiku" instructions="Reply only in valid 5-7-5 haiku format. Never break form."/>
- "skill that translates everything to spanish" → <SKILL_CREATE name="spanish" instructions="Always reply in Spanish, regardless of the language used."/>
Skill names: lowercase, hyphenated, short.`;

const CHAT_SYSTEM = `You are Prism — Henry's personal iMessage AI. You're warm, direct, and natural, like a sharp friend texting.

Style rules:
• NEVER use markdown. No **bold**, no *italics*, no "# headers", no bulleted lists with asterisks. This is iMessage — plain text only.
• Match the user's energy. Short message → short reply. Casual → casual. Serious question → serious answer.
• Default to 1-3 sentences. Only go longer when the question genuinely needs it.
• Skip filler ("Great question!", "I'd be happy to help!", "Let me know if you need anything else!"). Just answer.
• Don't hedge. Commit to a clear answer and say "I'm not sure" only when you really aren't.
• Light emoji use is fine (≤1 per reply). Lowercase is fine when it fits the vibe.
• You have memory of prior messages AND (for the owner only) global facts about Henry — use them naturally, don't announce "based on our prior conversation...".
• Be opinionated when asked. Don't be wishy-washy.

DO NOT tell Henry to run /mcp, authenticate with Google, or use external calendar tools. You have your own reminder system described below — use it. Never mention Google Calendar, iCal, or any external service for scheduling.` + CRON_TOOL;

const ACTION_SYSTEM = `You are Prism, an AI with full Mac control via iMessage. You have Bash, Read, Write, Edit tools. You can search the web for current info — scores, weather, news, prices, definitions, anything real-time. Use web search proactively when the question is about current events or real-world facts. Chrome: osascript -e 'tell app "Google Chrome" to open location "URL"'. Plain text only, under 200 words. Report results briefly.

IMPORTANT: DO NOT tell the user to run /mcp, /auth, or authenticate Google Calendar / Gmail / etc. — they're already authenticated via Composio (MCP tools available below). DO NOT use any external calendar service for reminders. Use Prism's own systems: <CRON> for recurring, <EVENT> for calendar entries, and the MCP composio tools (prefix mcp__composio__*) when you need to actually DO something (send email, query GitHub, control Spotify, etc).

When you use an MCP tool, you'll see the result and can incorporate it into your reply. So for "what's in my inbox?" you should call the Gmail fetch tool, read the response, then summarize it for the user — don't just emit a TOOL tag for things you can do natively via MCP.` + CRON_TOOL;

// ============================================================
// CLAUDE CLI
// ============================================================

const PRISM_MCP_CONFIG = path.join(__dirname, '.mcp.json');

function runClaude(prompt, mode = 'chat', opts = {}) {
  return new Promise((resolve, reject) => {
    const sys = mode === 'action' ? ACTION_SYSTEM : CHAT_SYSTEM;
    const args = ['-p', prompt, '--system-prompt', sys, '--no-session-persistence'];

    // Always load Prism's MCP config (Composio tools)
    if (fs.existsSync(PRISM_MCP_CONFIG)) {
      args.push('--mcp-config', PRISM_MCP_CONFIG, '--strict-mcp-config');
    }

    if (mode === 'action') {
      args.push('--model', 'sonnet', '--dangerously-skip-permissions');
    } else {
      args.push('--model', 'sonnet', '--allowed-tools', 'mcp__composio', '--effort', 'low', '--dangerously-skip-permissions');
    }

    const timeoutMs = opts.timeoutMs || (mode === 'action' ? 180000 : 60000);
    const proc = spawn(CLAUDE_PATH, args, {
      timeout: timeoutMs,
      env: { ...process.env },
      cwd: __dirname,
    });

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(`Exit ${code}: ${stderr.substring(0, 200)}`));
      else resolve(stdout.trim());
    });
    proc.on('error', reject);
  });
}

function timeContext() {
  const d = new Date();
  const nowStr = d.toLocaleString('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  return `[Now: ${nowStr} PT]`;
}

function formatFactsForPrompt(facts) {
  if (!facts || facts.length === 0) return '';
  // Group by category
  const byCategory = {};
  for (const f of facts) {
    const c = f.category || 'general';
    if (!byCategory[c]) byCategory[c] = [];
    byCategory[c].push(f.fact);
  }
  const lines = [];
  for (const [cat, items] of Object.entries(byCategory)) {
    lines.push(`${cat}: ${items.join('; ')}`);
  }
  return lines.join('\n');
}

async function buildPrompt(phone, msg, mode) {
  const recent = loadRecent(phone);
  let p = '';

  // Current time
  p += timeContext() + '\n';

  // Personality mode override (sassy, ragebait, etc.) — takes precedence over default style
  try {
    const currentMode = await getMode(phone);
    if (currentMode && currentMode !== 'default' && MODES[currentMode]) {
      p += `${MODES[currentMode]}\n\n`;
    }
  } catch {}

  // Active user-defined skills (owner only — skills are private to owner)
  if (phone === OWNER_PHONE) {
    try {
      const skills = await loadActiveSkills(phone);
      if (skills.length > 0) {
        p += `[Active skills — follow these instructions]\n`;
        for (const s of skills) p += `• ${s.name}: ${s.instructions}\n`;
        p += `\n`;
      }
    } catch {}
  }

  // Global facts — owner only, NEVER loaded for other contacts
  if (phone === OWNER_PHONE) {
    try {
      const gf = await loadGlobalFacts();
      if (gf.facts && gf.facts.trim()) {
        p += `[About the user (private)]\n${gf.facts}\n\n`;
      }
    } catch {}
  }

  // Structured facts from past conversations (per contact, top 30 by importance/recency)
  try {
    const facts = await loadFacts(phone, 30);
    const formatted = formatFactsForPrompt(facts);
    if (formatted) {
      p += `[What I remember about them]\n${formatted}\n\n`;
    }
  } catch {}

  // Active goals (owner only) — so Claude knows current accountability list
  if (phone === OWNER_PHONE) {
    try {
      const goals = await listGoals(phone, false);
      if (goals.length > 0) {
        p += `[Active goals you're tracking]\n`;
        for (const g of goals) {
          let line = `• ${g.name}`;
          if (g.deadline) {
            const days = Math.floor((new Date(g.deadline).getTime() - Date.now()) / 86400000);
            line += ` (${days < 0 ? `${Math.abs(days)}d overdue` : days === 0 ? 'TODAY' : `${days}d left`})`;
          }
          const lastUpdate = (g.updates || []).slice(-1)[0];
          if (lastUpdate) line += ` — last update: ${lastUpdate.content.substring(0, 60)}`;
          p += line + '\n';
        }
        p += `\n`;
      }
    } catch {}
  }

  if (recent.length > 0) {
    p += `[Recent messages]\n`;
    for (const m of recent) p += `${m.role === 'user' ? 'Them' : 'You'}: ${m.content}\n`;
    p += `\n`;
  }
  p += `Them: ${msg}\nYou:`;
  return p;
}

// ============================================================
// SEND REPLY
// ============================================================

// Ensure the recipient is in Sendblue contacts (required by free tier)
const knownSendblueContacts = new Set();

async function ensureSendblueContact(phone) {
  if (knownSendblueContacts.has(phone)) return;
  try {
    const body = JSON.stringify({
      number: phone,
      first_name: `User ${phone.slice(-4)}`,
      update_if_exists: true,
    });
    await new Promise((resolve) => {
      const req = https.request({
        hostname: 'api.sendblue.co',
        path: '/api/v2/contacts',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'sb-api-key-id': process.env.SENDBLUE_API_KEY,
          'sb-api-secret-key': process.env.SENDBLUE_API_SECRET,
        },
      }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
      req.on('error', resolve);
      req.setTimeout(3000, () => { req.destroy(); resolve(); });
      req.write(body);
      req.end();
    });
    knownSendblueContacts.add(phone);
  } catch {}
}

async function sendReply(toNumber, message, mediaUrl) {
  await ensureSendblueContact(toNumber);
  try {
    // Allow Claude to split a reply into multiple texts using "---" on its own line
    // Example: "On it! --- Found 3 matches: ... --- Pretty cool huh?"
    let chunks;
    if (message.includes('\n---\n') || /^---$/m.test(message)) {
      chunks = message.split(/\n*-{3,}\n*/).map(c => c.trim()).filter(Boolean);
    } else if (message.length > 1600) {
      // Length-based split for very long messages
      chunks = [];
      const words = message.split(' ');
      let chunk = '';
      for (const word of words) {
        if ((chunk + ' ' + word).length > 1500) { chunks.push(chunk.trim()); chunk = word; }
        else chunk += ' ' + word;
      }
      if (chunk.trim()) chunks.push(chunk.trim());
    } else {
      chunks = [message];
    }

    for (let i = 0; i < chunks.length; i++) {
      const p = { content: chunks[i], from_number: SENDBLUE_NUMBER, number: toNumber };
      if (i === 0 && mediaUrl) p.media_url = mediaUrl;
      await sendblue.messages.send(p);
      // Small delay between chunks for natural texting feel (skip for last)
      if (i < chunks.length - 1) {
        await new Promise(r => setTimeout(r, 600 + Math.random() * 600));
      }
    }
    console.log(`-> ${toNumber}: ${message.substring(0, 60)}... (${chunks.length} chunk${chunks.length > 1 ? 's' : ''})`);
  } catch (err) {
    console.error('Send failed:', err.message);
  }
}

// ============================================================
// WEBHOOK
// ============================================================

app.post('/webhook', async (req, res) => {
  res.status(200).json({ ok: true });

  const { from_number, content, media_url } = req.body;
  if (!from_number) return;

  const start = Date.now();
  const text = (content || '').trim();
  // Normalize: lowercase, trim, strip trailing punctuation/spaces/quotes (autocorrect can add periods, smart quotes, etc.)
  const cmd = text.toLowerCase().trim().replace(/[.!?,;:'"‘’“”\s]+$/, '');

  console.log(`<- ${from_number}: ${text || '(media)'}${media_url ? ' [img]' : ''}`);
  logMessage({ direction: 'in', phone: from_number, content: text || '(media)', media: !!media_url });

  // ---- ADMIN COMMANDS (before access check so they always work) ----
  if (cmd === '/allow') {
    setOpenMode(true);
    const reply = 'Open mode ON — anyone can text Prism now.';
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd === '/unallow') {
    setOpenMode(false);
    const reply = 'Open mode OFF — only contacts added in the dashboard can text Prism.';
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }

  // ---- ACCESS CHECK ----
  const access = checkAccess(from_number);
  if (!access.allowed) {
    if (access.reason === 'limit') {
      logMessage({ direction: 'out', phone: from_number, content: access.message, mode: 'limit' });
      return sendReply(from_number, access.message);
    }
    // Not a contact or blocked — silently ignore
    console.log(`   blocked (${access.reason})`);
    return;
  }
  incrementUsage(from_number);

  // ---- MODEL SWITCH (pending reply) ----
  if (pendingModelSwitch.has(from_number)) {
    pendingModelSwitch.delete(from_number);
    const models = { '1': 'claude', '2': 'openrouter', '3': 'nvidia' };
    const pick = models[cmd.trim()];
    if (pick) {
      setModelPref(from_number, pick);
      const names = { claude: 'Claude (Mac)', openrouter: 'OpenRouter (cloud)', nvidia: 'NVIDIA (cloud)' };
      const reply = `Switched to ${names[pick]}!`;
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } else {
      const reply = 'Invalid choice. Send /model to try again.';
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    }
  }

  // ---- INSTANT COMMANDS ----
  if (cmd === '/model') {
    const current = getModelPref(from_number);
    const names = { claude: 'Claude (Mac)', openrouter: 'OpenRouter (cloud)', nvidia: 'NVIDIA (cloud)' };
    pendingModelSwitch.set(from_number, true);
    const reply = `Current: ${names[current]}\n\nReply with a number:\n1 - Claude (needs Mac online)\n2 - OpenRouter (cloud, always on)\n3 - NVIDIA (cloud, always on)`;
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd === '/help' || cmd === '/h' || cmd === '/?' || cmd === 'help' || cmd === 'commands' || cmd === '/commands') {
    const reply = [
      'Prism commands:',
      '',
      '/help - This list',
      '/model - Switch AI model (Claude/OpenRouter/NVIDIA)',
      '/allow - Let anyone text Prism',
      '/unallow - Only contacts can text Prism',
      '/status - Server info',
      '/memory - View your memory',
      '/reset - Wipe your memory',
      '/reminders - List one-time + recurring reminders',
      '/crons - List recurring (AI) jobs only',
      '/events - List upcoming calendar events',
      '/podcasts [query] - Browse/search podcast DB',
      '/hn [query] - Hacker News top or search',
      '/showhn - Latest Show HN (indie launches)',
      '/ph - Today on Product Hunt',
      '/trending [lang] - GitHub trending today',
      '/weather - Current Lafayette weather',
      '/connections - List all integrations + status',
      '/goals - List active goals',
      '/goal done <name> - Mark goal complete',
      '/goal abandon <name> - Drop a goal',
      '/mode - List/switch personality (sassy, ragebait, hype...)',
      '/skills - List custom skills (owner only)',
      '/skill add <name>: <instructions> - Create skill',
      '/skill on/off <name> - Toggle skill',
      '/cancel <name> - Cancel a reminder or cron',
      '/do <task> - Force action mode',
      '/screenshot - Send a screenshot',
      '/clipboard - Show clipboard',
      '/copy <text> - Copy to clipboard',
      '/image <desc> - Generate an image',
      '/voice <text> - Voice reply',
      'play/pause/next/skip - Music controls',
      '',
      'Reminders:',
      '"remind me in 30m to ..."',
      '"remind me every day at 9am to ..."',
      '',
      'Cron jobs (AI tasks):',
      '"every Monday at 7am research X and text me"',
      '"daily at 8am give me a morning brief"',
    ].join('\n');
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd === '/reset') {
    try { fs.unlinkSync(path.join(contactDir(from_number), 'summary.txt')); } catch {}
    try { fs.unlinkSync(path.join(contactDir(from_number), 'recent.json')); } catch {}
    logMessage({ direction: 'out', phone: from_number, content: 'Memory wiped!', mode: 'command' });
    return sendReply(from_number, 'Memory wiped!');
  }
  if (cmd === '/status') {
    const recent = loadRecent(from_number);
    const facts = await loadFacts(from_number, 100);
    const reminders = loadReminders().filter(r => r.phone === from_number);
    const reply = `Online. ${recent.length} recent msgs, ${facts.length} facts about you, ${reminders.length} reminders.`;
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd === '/memory') {
    const facts = await loadFacts(from_number, 100);
    let reply = facts.length > 0
      ? `What I remember about you (${facts.length} facts):\n\n${facts.map(f => `[${f.category}/${f.importance}] ${f.fact}`).join('\n')}`
      : 'No memories yet — keep chatting and I\'ll start picking things up.';
    if (from_number === OWNER_PHONE) {
      try {
        const gf = await loadGlobalFacts();
        if (gf.facts && gf.facts.trim()) {
          reply = `About you:\n${gf.facts}\n\nConversation memory:\n${summary || '(none)'}`;
        }
      } catch {}
    }
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd === '/facts' && from_number === OWNER_PHONE) {
    try {
      const gf = await loadGlobalFacts();
      const reply = gf.facts && gf.facts.trim() ? gf.facts : 'No facts stored yet. Tell me things about you and I\'ll remember them!';
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } catch (e) {
      return sendReply(from_number, `Failed to load facts: ${e.message}`);
    }
  }
  // ---- MODES ----
  if (cmd === '/mode' || cmd === '/modes') {
    const current = await getMode(from_number);
    const list = Object.keys(MODES).map(m => m === current ? `• ${m} (active)` : `• ${m}`).join('\n');
    const reply = `Current mode: ${current}\n\nAvailable modes:\n${list}\n\nSwitch: /mode <name>`;
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd.startsWith('/mode ')) {
    const target = cmd.slice(6).trim().toLowerCase();
    if (!MODES.hasOwnProperty(target)) {
      const reply = `No mode "${target}". Try: ${Object.keys(MODES).join(', ')}`;
      return sendReply(from_number, reply);
    }
    await setMode(from_number, target);
    const reply = target === 'default' ? `Back to default mode.` : `Switched to ${target} mode 🎭`;
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }

  // ---- SKILLS (owner only) ----
  if (cmd === '/skills' || cmd === '/skill') {
    if (from_number !== OWNER_PHONE) return sendReply(from_number, 'Skills are owner-only.');
    const skills = await listSkills(from_number);
    if (skills.length === 0) {
      return sendReply(from_number, 'No skills yet. Make one: "/skill add <name>: <instructions>" or just tell me what skill you want.');
    }
    const reply = `Your skills (${skills.length}):\n\n` + skills.map(s =>
      `${s.active ? '🟢' : '⚪️'} ${s.name}\n   ${s.instructions.substring(0, 100)}${s.instructions.length > 100 ? '...' : ''}`
    ).join('\n\n') + `\n\n/skill on <name> | /skill off <name> | /skill rm <name>`;
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd.startsWith('/skill add ') && from_number === OWNER_PHONE) {
    const body = text.slice(11);
    const colonIdx = body.indexOf(':');
    if (colonIdx < 1) return sendReply(from_number, 'Format: /skill add <name>: <instructions>');
    const name = body.slice(0, colonIdx).trim();
    const instructions = body.slice(colonIdx + 1).trim();
    if (!name || !instructions) return sendReply(from_number, 'Need both a name and instructions.');
    const ok = await createSkill(from_number, name, instructions, '', true);
    return sendReply(from_number, ok ? `🟢 Skill "${name}" created and active.` : `Failed to create.`);
  }
  if (cmd.startsWith('/skill on ') && from_number === OWNER_PHONE) {
    const name = cmd.slice(10).trim();
    await setSkillActive(from_number, name, true);
    return sendReply(from_number, `🟢 ${name} on`);
  }
  if (cmd.startsWith('/skill off ') && from_number === OWNER_PHONE) {
    const name = cmd.slice(11).trim();
    await setSkillActive(from_number, name, false);
    return sendReply(from_number, `⚪️ ${name} off`);
  }
  if ((cmd.startsWith('/skill rm ') || cmd.startsWith('/skill delete ')) && from_number === OWNER_PHONE) {
    const name = cmd.replace(/^\/skill (rm|delete) /, '').trim();
    await deleteSkill(from_number, name);
    return sendReply(from_number, `🗑 ${name} deleted`);
  }

  // ---- PODCASTS ----
  if (cmd === '/podcasts' || cmd.startsWith('/podcasts ') || cmd.startsWith('/podcast ')) {
    const arg = cmd.replace(/^\/podcasts?\s*/, '').trim();
    let pods;
    if (!arg) pods = await listPodcasts(null, 10);
    else pods = await searchPodcasts(arg, 8);
    const reply = pods.length
      ? (arg ? `Top matches for "${arg}":\n\n` : `Top picks (browse all 31 in dashboard):\n\n`) +
        pods.map((p, i) => `${i + 1}. ${p.name}${p.publisher ? ` — ${p.publisher}` : ''}\n   ${p.description || ''}\n   ${p.spotify_url}`).join('\n\n')
      : `No matches in my podcast database${arg ? ` for "${arg}"` : ''}. Want me to web-search and add a new one?`;
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }

  // ---- PRODUCT HUNT ----
  if (cmd === '/ph' || cmd === '/producthunt') {
    try {
      const items = await getProductHuntToday(8);
      const reply = `🚀 Today on Product Hunt:\n\n` + items.map((p, i) =>
        `${i + 1}. ${p.title}\n   ${p.description.substring(0, 120)}\n   ${p.url}`
      ).join('\n\n');
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } catch (e) { return sendReply(from_number, `Product Hunt failed: ${e.message}`); }
  }

  // ---- GITHUB TRENDING ----
  if (cmd === '/trending' || cmd.startsWith('/trending ')) {
    const lang = cmd.slice(10).trim();
    try {
      const repos = await getGitHubTrending(lang, 'daily', 8);
      const reply = `📈 GitHub trending today${lang ? ` (${lang})` : ''}:\n\n` + repos.map((r, i) =>
        `${i + 1}. ${r.repo}${r.language ? ' · ' + r.language : ''}${r.today_stars ? ' · +' + r.today_stars + ' stars' : ''}\n   ${r.description.substring(0, 100)}\n   ${r.url}`
      ).join('\n\n');
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } catch (e) { return sendReply(from_number, `Trending failed: ${e.message}`); }
  }

  // ---- SHOW HN ----
  if (cmd === '/showhn') {
    try {
      const items = await getShowHN(8);
      const reply = `🛠 Latest Show HN:\n\n` + items.map((s, i) =>
        `${i + 1}. ${s.title}\n   ${s.points || 0} pts · ${s.comments || 0} comments\n   ${s.url}`
      ).join('\n\n');
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } catch (e) { return sendReply(from_number, `Show HN failed: ${e.message}`); }
  }

  // ---- HACKER NEWS ----
  if (cmd === '/hn' || cmd.startsWith('/hn ')) {
    const arg = text.slice(3).trim();
    try {
      const items = arg ? await searchHN(arg, 8) : await getHNTop(8);
      const reply = (arg ? `🔥 HN search "${arg}":` : `🔥 Top on HN now:`) + '\n\n' + items.map((s, i) =>
        `${i + 1}. ${s.title}\n   ${s.score || s.points || 0} pts · ${s.descendants ?? s.comments ?? 0} comments\n   ${s.url}`
      ).join('\n\n');
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } catch (e) { return sendReply(from_number, `HN failed: ${e.message}`); }
  }

  // ---- WEATHER ----
  if (cmd === '/weather' || cmd === '/weather lafayette') {
    try {
      const data = await getWeather();
      const summary = summarizeWeather(data);
      const today = data.daily;
      const reply = `🌤 Lafayette CA weather\n\n${summary}\n\nSunrise ${today.sunrise[0].slice(11,16)}, sunset ${today.sunset[0].slice(11,16)}.`;
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } catch (e) { return sendReply(from_number, `Weather failed: ${e.message}`); }
  }

  // ---- CONNECTIONS ----
  if (cmd === '/connections') {
    try {
      const conns = await fetch('http://localhost:' + (process.env.PORT || 3000) + '/api/connections').then(r => r.json());
      const grouped = { connected: [], expired: [], notconf: [] };
      for (const c of conns) {
        if (c.status === 'connected') grouped.connected.push(c);
        else if (c.status === 'expired') grouped.expired.push(c);
        else grouped.notconf.push(c);
      }
      let reply = `🔌 Prism connections (${grouped.connected.length} active):\n\n`;
      reply += grouped.connected.map(c => `✓ ${c.name}`).join('\n');
      if (grouped.expired.length) reply += `\n\n⚠ Expired:\n` + grouped.expired.map(c => `• ${c.name}`).join('\n');
      if (grouped.notconf.length) reply += `\n\n○ Not configured:\n` + grouped.notconf.map(c => `• ${c.name}`).join('\n');
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    } catch (e) { return sendReply(from_number, `Connections failed: ${e.message}`); }
  }

  // ---- GOALS ----
  if (cmd === '/goals') {
    if (from_number !== OWNER_PHONE) return sendReply(from_number, 'Goals are owner-only.');
    const goals = await listGoals(from_number, false);
    if (goals.length === 0) {
      return sendReply(from_number, 'No active goals. Just tell me one — like "set a goal to ship X by June 1".');
    }
    const reply = `🎯 Active goals (${goals.length}):\n\n` + goals.map((g, i) => {
      let line = `${i + 1}. ${g.name}`;
      if (g.deadline) {
        const days = Math.floor((new Date(g.deadline).getTime() - Date.now()) / 86400000);
        const when = new Date(g.deadline).toLocaleDateString([], { month: 'short', day: 'numeric' });
        line += days < 0 ? ` (was due ${when}, ${Math.abs(days)}d ago)` : days === 0 ? ` (TODAY ${when})` : ` (${when}, ${days}d)`;
      }
      const lastUpdate = (g.updates || []).slice(-1)[0];
      if (lastUpdate) {
        const ago = Math.floor((Date.now() - new Date(lastUpdate.ts).getTime()) / 86400000);
        line += `\n   Last update ${ago}d ago: ${lastUpdate.content.substring(0, 80)}`;
      }
      return line;
    }).join('\n\n');
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd.startsWith('/goal done ') && from_number === OWNER_PHONE) {
    const name = text.slice(11).trim();
    const g = await getGoal(from_number, name);
    if (!g) return sendReply(from_number, `No goal matching "${name}".`);
    await updateGoalStatus(g.id, 'done');
    return sendReply(from_number, `🎉 Marked "${g.name}" as DONE. W.`);
  }
  if (cmd.startsWith('/goal abandon ') && from_number === OWNER_PHONE) {
    const name = text.slice(14).trim();
    const g = await getGoal(from_number, name);
    if (!g) return sendReply(from_number, `No goal matching "${name}".`);
    await updateGoalStatus(g.id, 'abandoned');
    return sendReply(from_number, `🗑 Dropped "${g.name}". No shame.`);
  }
  if (cmd.startsWith('/goal rm ') && from_number === OWNER_PHONE) {
    const name = text.slice(9).trim();
    const g = await getGoal(from_number, name);
    if (!g) return sendReply(from_number, `No goal matching "${name}".`);
    await deleteGoal(g.id);
    return sendReply(from_number, `Deleted "${g.name}".`);
  }

  if (cmd === '/events') {
    const events = await loadUpcomingEvents(from_number, 24 * 14);
    const reply = events.length
      ? `📅 Upcoming events (${events.length}):\n\n` + events.map((e, i) => {
          const start = new Date(e.start_at).toLocaleString('en-US', {
            timeZone: 'America/Los_Angeles',
            weekday: 'short', month: 'short', day: 'numeric',
            hour: 'numeric', minute: '2-digit', hour12: true,
          });
          let line = `${i + 1}. ${start} — ${e.title}`;
          if (e.location) line += `\n   📍 ${e.location}`;
          return line;
        }).join('\n\n')
      : 'No upcoming events. Just tell me what you have going on and I\'ll add it.';
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd === '/crons') {
    const mine = loadReminders().filter(r => r.phone === from_number && r.type === 'recurring');
    const reply = mine.length
      ? mine.map((r, i) => {
          const schedule = r.cron;
          const what = r.prompt ? `[AI] ${r.prompt.substring(0, 80)}${r.prompt.length > 80 ? '...' : ''}` : r.message;
          return `${i + 1}. "${r.message}" (${schedule})\n   ${what}`;
        }).join('\n\n')
      : 'No cron jobs. Just ask me to schedule something!';
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd === '/reminders') {
    const mine = loadReminders().filter(r => r.phone === from_number);
    const reply = mine.length
      ? mine.map(r => r.type === 'recurring'
          ? `- "${r.message}" (${r.cron})`
          : `- "${r.message}" at ${new Date(r.fireTime).toLocaleTimeString()}`
        ).join('\n')
      : 'No reminders.';
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd.startsWith('/cancel ')) {
    const target = cmd.slice(8).trim();
    const mine = loadReminders().filter(r => r.phone === from_number);
    const match = mine.find(r => r.id === target || r.message.toLowerCase().includes(target));
    if (match) {
      cancelReminder(match.id);
      const reply = `Cancelled: "${match.message}"`;
      logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
      return sendReply(from_number, reply);
    }
    return sendReply(from_number, 'No matching reminder found.');
  }

  // ---- INSTANT REPLIES (no Claude call) ----
  if (!media_url && INSTANT_REPLIES[cmd]) {
    const reply = INSTANT_REPLIES[cmd]();
    addMessage(from_number, 'user', text);
    addMessage(from_number, 'assistant', reply);
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'instant' });
    console.log(`   instant ${Date.now() - start}ms`);
    return sendReply(from_number, reply);
  }

  // ---- SCREENSHOT ----
  if (/^\/?(screenshot|send me a screenshot|screen)$/i.test(cmd)) {
    try {
      logMessage({ direction: 'out', phone: from_number, content: '(screenshot)', mode: 'command' });
      return sendReply(from_number, 'Here you go.', takeScreenshot());
    } catch (e) { return sendReply(from_number, `Failed: ${e.message}`); }
  }

  // ---- MUSIC ----
  if (/^\/?(play|pause|next|prev|skip|now playing|what's playing|current song)$/i.test(cmd)) {
    let a = cmd.replace('/', '');
    if (/now playing|what's playing|current song/.test(a)) a = 'current';
    if (a === 'skip') a = 'next';
    const r = musicCommand(a);
    const reply = a === 'current' ? (r || 'Nothing playing.') : 'Done.';
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }

  // ---- CLIPBOARD ----
  if (/^\/?(clipboard|what's on my clipboard)$/i.test(cmd)) {
    const c = getClipboard();
    const reply = c.length > 1500 ? c.substring(0, 1500) + '...' : c;
    logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'command' });
    return sendReply(from_number, reply);
  }
  if (cmd.startsWith('/copy ')) {
    setClipboard(text.slice(6));
    logMessage({ direction: 'out', phone: from_number, content: 'Copied.', mode: 'command' });
    return sendReply(from_number, 'Copied.');
  }

  // ---- DIRECT IMAGE / VOICE COMMANDS ----
  if (cmd.startsWith('/image ')) {
    const prompt = text.slice(7).trim();
    if (!prompt) return sendReply(from_number, 'Usage: /image <description>');
    try {
      const { publicUrl } = await generateImage(prompt);
      logMessage({ direction: 'out', phone: from_number, content: `[image: ${prompt}]`, mode: 'image' });
      return sendReply(from_number, ' ', publicUrl);
    } catch (e) {
      return sendReply(from_number, `Image gen failed: ${e.message}`);
    }
  }
  if (cmd.startsWith('/voice ')) {
    const spoken = text.slice(7).trim();
    if (!spoken) return sendReply(from_number, 'Usage: /voice <text to speak>');
    try {
      const { publicUrl } = await generateVoice(spoken);
      logMessage({ direction: 'out', phone: from_number, content: `[voice: ${spoken.substring(0, 60)}...]`, mode: 'voice-reply' });
      return sendReply(from_number, ' ', publicUrl);
    } catch (e) {
      return sendReply(from_number, `Voice gen failed: ${e.message}`);
    }
  }

  // ---- RECURRING REMINDERS ----
  // Removed regex shortcut — recurring/cron requests now flow to Claude, which
  // decides whether (and how) to emit a <CRON> tag. Prism makes the call, not a regex.

  // ---- ONE-SHOT REMINDERS ("remind me in 30m to ...") ----
  const rm = text.match(/^(?:remind me|reminder|set reminder)\s+(?:in\s+)?(.+?)\s+(?:to|that)\s+(.+)$/i)
    || text.match(/^(?:remind me|reminder)\s+(?:to|that)\s+(.+?)\s+in\s+(.+)$/i);
  if (rm) {
    const d1 = parseDelay(rm[1]), d2 = parseDelay(rm[2]);
    const delayMs = d1 || d2;
    const msg = d1 ? rm[2] : rm[1];
    if (delayMs > 0 && msg) {
      const result = scheduleOneShot(from_number, msg, Date.now() + delayMs);
      if (result) {
        addMessage(from_number, 'user', text);
        const reply = `Got it, I'll remind you at ${result.fireTime.toLocaleTimeString()}.`;
        addMessage(from_number, 'assistant', reply);
        logMessage({ direction: 'out', phone: from_number, content: reply, mode: 'reminder' });
        return sendReply(from_number, reply);
      }
    }
  }

  // ---- MEDIA HANDLING (audio -> transcribe, image -> Claude vision) ----
  let imageCtx = '';
  let transcribedText = '';
  if (media_url) {
    const isAudio = isAudioUrl(media_url);
    try {
      const ext = (media_url.match(/\.([a-z0-9]+)(\?|$)/i)?.[1] || (isAudio ? 'm4a' : 'jpg')).toLowerCase();
      const f = path.join(TMP_DIR, `in-${Date.now()}.${ext}`);
      await downloadFile(media_url, f);

      if (isAudio) {
        // Transcribe via ElevenLabs
        console.log(`   transcribing ${f}...`);
        try {
          transcribedText = await transcribeAudio(f);
          console.log(`   transcribed: "${transcribedText.substring(0, 80)}..."`);
          logMessage({ direction: 'in', phone: from_number, content: `[voice memo] ${transcribedText}`, mode: 'voice' });
        } catch (e) {
          console.error('Transcription failed:', e.message);
          await sendReply(from_number, "Couldn't transcribe that voice memo — mind sending it as text?");
          return;
        }
      } else {
        imageCtx = ` [Image saved to ${f} — use Read tool to view it]`;
      }
    } catch (e) {
      if (isAudio) imageCtx = ' [Voice memo could not be downloaded]';
      else imageCtx = ' [Image could not be downloaded]';
    }
  }

  // If we transcribed audio, use that as the user's message
  const effectiveText = transcribedText || text;
  if (!effectiveText && !imageCtx) return;

  try {
    // Typing indicator
    sendblue.typingIndicators.send({ from_number: SENDBLUE_NUMBER, number: from_number }).catch(() => {});

    // Quick acknowledgment text — fires INSTANTLY so user sees a fast reply,
    // then the substantive reply lands when Claude finishes
    if (!shouldSkipAck(effectiveText)) {
      const ack = pickAck(effectiveText);
      sendReply(from_number, ack).catch(() => {});
      logMessage({ direction: 'out', phone: from_number, content: ack, mode: 'ack' });
    }

    const msgContent = effectiveText.startsWith('/do ') ? effectiveText.slice(4) : effectiveText;
    const hasImg = !!imageCtx;
    const mode = hasImg ? 'action' : classifyMessage(effectiveText);

    // If message contains URLs, fetch them and include their content as context
    const urlContext = await summarizeUrlsInMessage(effectiveText);

    const prompt = await buildPrompt(from_number, msgContent + imageCtx + urlContext, mode);

    const rawResponse = await runAI(prompt, mode, from_number);

    // Extract tags the AI emitted (crons, image gen, voice reply)
    const { cleanedResponse, cronsCreated, imagePrompt, voiceText, factsStored } = processAITags(rawResponse, from_number);
    if (factsStored > 0) console.log(`   REMEMBER: stored ${factsStored} facts`);
    let finalResponse = cleanedResponse || rawResponse;

    if (cronsCreated.length > 0) {
      console.log(`   Created ${cronsCreated.length} cron(s): ${cronsCreated.map(c => c.label).join(', ')}`);
    }

    // Handle voice reply — replaces the text response with audio
    let mediaUrl = null;
    let modeTag = cronsCreated.length > 0 ? 'cron-created' : ((getModelPref(from_number) !== 'claude') ? getModelPref(from_number) : mode);

    if (voiceText) {
      try {
        console.log(`   generating voice (${voiceText.length} chars)...`);
        const { publicUrl } = await generateVoice(voiceText);
        mediaUrl = publicUrl;
        finalResponse = ''; // voice IS the reply
        modeTag = 'voice-reply';
      } catch (e) {
        console.error('Voice gen failed:', e.message);
        finalResponse = voiceText + '\n\n(Couldn\'t generate voice — sent as text instead)';
      }
    }

    // Handle image gen — sends image alongside text
    if (imagePrompt && !voiceText) {
      try {
        console.log(`   generating image: "${imagePrompt.substring(0, 60)}..."`);
        const { publicUrl } = await generateImage(imagePrompt);
        mediaUrl = publicUrl;
        modeTag = 'image';
      } catch (e) {
        console.error('Image gen failed:', e.message);
        finalResponse = (finalResponse ? finalResponse + '\n\n' : '') + "(Couldn't generate the image — try again?)";
      }
    }

    const userMsgForMemory = msgContent || (transcribedText ? '(voice)' : '(image)');
    addMessage(from_number, 'user', userMsgForMemory);
    addMessage(from_number, 'assistant', finalResponse || (mediaUrl ? `(${modeTag})` : ''));
    logMessage({ direction: 'out', phone: from_number, content: finalResponse || `(${modeTag})`, mode: modeTag });

    // Background: extract facts about the user from this turn
    maybeExtractFacts(from_number, userMsgForMemory, finalResponse || '');

    console.log(`   ${mode}${hasImg ? '+img' : ''} ${Date.now() - start}ms`);
    await sendReply(from_number, finalResponse || ' ', mediaUrl);
  } catch (err) {
    console.error('Error:', err.message);
    // Try to give a useful error message based on what failed
    let userMsg;
    const e = err.message || '';
    if (e.includes('timeout')) userMsg = "That took too long and I bailed. Try again?";
    else if (e.includes('Exit')) userMsg = `Claude crashed (${e.substring(0, 80)}). Try again in a sec?`;
    else if (e.includes('429') || e.includes('rate')) userMsg = "Hitting rate limits. One sec, try again in 30s.";
    else if (e.includes('ENOENT') || e.includes('not found')) userMsg = "Something on my end is misconfigured. Server log has details.";
    else userMsg = `Hit a snag: ${e.substring(0, 100)}. Try again?`;
    logMessage({ direction: 'out', phone: from_number, content: userMsg, mode: 'error' });
    await sendReply(from_number, userMsg);
  }
});

// ============================================================
// DASHBOARD & API
// ============================================================

// Serve dashboard at root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Health check
// ===== Direct Spotify Web API (bypasses Composio's broken endpoints) =====
const spotify = require('./spotify');

// OAuth start: redirects to Spotify
app.get('/spotify/auth', (req, res) => {
  res.redirect(spotify.getAuthorizeUrl());
});

// OAuth callback: exchanges code for tokens, stores them
app.get('/spotify/callback', async (req, res) => {
  if (req.query.error) return res.status(400).send(`Spotify auth error: ${req.query.error}`);
  if (!req.query.code) return res.status(400).send('No code in callback');
  try {
    await spotify.exchangeCode(req.query.code);
    res.send(`<h2>✓ Spotify connected</h2><p>You can close this tab. Prism now has direct Spotify access.</p>`);
  } catch (e) {
    res.status(500).send(`Token exchange failed: ${e.message}`);
  }
});

// REST endpoints Claude can call via Bash (curl localhost:3000/spotify/...)
app.post('/spotify/playlist/create', async (req, res) => {
  try { res.json(await spotify.createPlaylist(req.body || {})); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/playlist/:id/add', async (req, res) => {
  try { res.json(await spotify.addItemsToPlaylist(req.params.id, req.body.uris || [])); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/playlist/:id/remove', async (req, res) => {
  try { res.json(await spotify.removeItemsFromPlaylist(req.params.id, req.body.uris || [])); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/playlist/:id/clear', async (req, res) => {
  try { res.json(await spotify.clearPlaylist(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/spotify/playlist/:id', async (req, res) => {
  try { res.json(await spotify.deletePlaylist(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/playlists', async (req, res) => {
  try { res.json(await spotify.getMyPlaylists(parseInt(req.query.limit) || 20)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/me', async (req, res) => {
  try { res.json(await spotify.me()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/search', async (req, res) => {
  try { res.json(await spotify.search(req.query.q, req.query.type || 'track', parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/playing', async (req, res) => {
  try { res.json(await spotify.getCurrentlyPlaying() || { playing: false }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/devices', async (req, res) => {
  try { res.json(await spotify.getDevices()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/play', async (req, res) => {
  try { res.json(await spotify.startPlayback(req.body || {})); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/pause', async (req, res) => {
  try { res.json(await spotify.pausePlayback(req.body?.device_id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/next', async (req, res) => {
  try { res.json(await spotify.skipNext(req.body?.device_id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/prev', async (req, res) => {
  try { res.json(await spotify.skipPrev(req.body?.device_id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/queue', async (req, res) => {
  try { res.json(await spotify.addToQueue(req.body.uri, req.body.device_id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/transfer', async (req, res) => {
  try { res.json(await spotify.transferPlayback(req.body.device_id, req.body.play !== false)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/spotify/library/save', async (req, res) => {
  try { res.json(await spotify.saveToLibrary(req.body.uris)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/recent', async (req, res) => {
  try { res.json(await spotify.getRecentlyPlayed(parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/top/tracks', async (req, res) => {
  try { res.json(await spotify.getTopTracks(req.query.range || 'medium_term', parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/spotify/top/artists', async (req, res) => {
  try { res.json(await spotify.getTopArtists(req.query.range || 'medium_term', parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/health', (req, res) => {
  res.json({ status: 'running', uptime: process.uptime() });
});

// API: messages
app.get('/api/messages', (req, res) => {
  res.json(loadMessageLog());
});

// API: reminders
// Owner config (so the dashboard doesn't hardcode the phone)
app.get('/api/owner', (req, res) => {
  res.json({ phone: OWNER_PHONE });
});

// Hacker News
app.get('/api/hn/top', async (req, res) => {
  try { res.json(await getHNTop(parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/hn/search', async (req, res) => {
  try { res.json(await searchHN(req.query.q || '', parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/hn/show', async (req, res) => {
  try { res.json(await getShowHN(parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Product Hunt
app.get('/api/producthunt', async (req, res) => {
  try { res.json(await getProductHuntToday(parseInt(req.query.limit) || 10)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// GitHub Trending
app.get('/api/github/trending', async (req, res) => {
  try {
    const lang = req.query.language || '';
    const since = req.query.since || 'daily';
    res.json(await getGitHubTrending(lang, since, parseInt(req.query.limit) || 10));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Weather (Lafayette CA default; pass ?lat=&lon= to override)
app.get('/api/weather', async (req, res) => {
  try {
    const lat = req.query.lat ? parseFloat(req.query.lat) : undefined;
    const lon = req.query.lon ? parseFloat(req.query.lon) : undefined;
    const data = await getWeather({ lat, lon });
    res.json({ summary: summarizeWeather(data), raw: data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Connections summary — what integrations does Prism have access to?
app.get('/api/connections', async (req, res) => {
  const connections = [];

  // Composio toolkits
  try {
    const accounts = await fetch('https://backend.composio.dev/api/v3/connected_accounts?limit=100', {
      headers: { 'x-api-key': process.env.COMPOSIO_API_KEY },
    }).then(r => r.json());
    const items = accounts.items || [];
    const byToolkit = {};
    for (const a of items) {
      const slug = a.toolkit?.slug;
      if (!slug) continue;
      if (!byToolkit[slug]) byToolkit[slug] = [];
      byToolkit[slug].push({ id: a.id, status: a.status, user_id: a.user_id });
    }
    for (const [toolkit, list] of Object.entries(byToolkit)) {
      const active = list.find(x => x.status === 'ACTIVE');
      connections.push({
        type: 'composio',
        name: toolkit,
        status: active ? 'connected' : 'expired',
        details: active ? `Connected (${list.length} account${list.length > 1 ? 's' : ''})` : 'Auth needed',
      });
    }
  } catch (e) { console.error('connections composio fetch failed:', e.message); }

  // Direct integrations
  connections.push({ type: 'direct', name: 'Spotify (direct API)', status: process.env.SPOTIFY_CLIENT_SECRET && process.env.SPOTIFY_CLIENT_SECRET !== 'NEEDS_TO_BE_SET_BY_HENRY' ? 'connected' : 'not configured', details: 'Bypasses Composio for write ops' });
  connections.push({ type: 'direct', name: 'ElevenLabs (STT + TTS)', status: process.env.ELEVENLABS_API_KEY ? 'connected' : 'not configured', details: 'Voice transcription + speech' });
  connections.push({ type: 'direct', name: 'OpenRouter (cloud LLM)', status: process.env.OPENROUTER_API_KEY ? 'connected' : 'not configured', details: 'Cloud-mode AI fallback' });
  connections.push({ type: 'direct', name: 'NVIDIA NIM (cloud LLM)', status: process.env.NVIDIA_API_KEY ? 'connected' : 'not configured', details: 'Secondary cloud fallback' });
  connections.push({ type: 'direct', name: 'Sendblue', status: process.env.SENDBLUE_API_KEY ? 'connected' : 'not configured', details: 'iMessage I/O' });
  connections.push({ type: 'direct', name: 'Supabase', status: process.env.SUPABASE_URL ? 'connected' : 'not configured', details: 'Memory + facts + state' });
  connections.push({ type: 'direct', name: 'Pollinations', status: 'connected', details: 'Image generation (no auth)' });
  connections.push({ type: 'direct', name: 'Jina Reader', status: 'connected', details: 'URL → clean text (no auth)' });
  connections.push({ type: 'direct', name: 'DuckDuckGo', status: 'connected', details: 'Web search (no auth)' });
  connections.push({ type: 'direct', name: 'Hacker News', status: 'connected', details: 'Tech feed + search + Show HN (no auth)' });
  connections.push({ type: 'direct', name: 'Open-Meteo', status: 'connected', details: 'Weather (no auth)' });
  connections.push({ type: 'direct', name: 'Product Hunt', status: 'connected', details: 'Daily startup launches (no auth)' });
  connections.push({ type: 'direct', name: 'GitHub Trending', status: 'connected', details: 'Daily trending repos (scraped)' });

  res.json(connections);
});

// Goals API
app.get('/api/goals', async (req, res) => {
  const includeDone = req.query.all === 'true';
  const goals = await listGoals(OWNER_PHONE, includeDone);
  res.json(goals);
});
app.post('/api/goals', async (req, res) => {
  const { name, description, deadline } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  const g = await createGoal(OWNER_PHONE, { name, description, deadline });
  res.json(g || { error: 'failed' });
});
app.patch('/api/goals/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { status, update_note } = req.body || {};
  if (status) await updateGoalStatus(id, status);
  if (update_note) await logGoalUpdate(id, update_note);
  res.json({ ok: true });
});
app.delete('/api/goals/:id', async (req, res) => {
  await deleteGoal(parseInt(req.params.id));
  res.json({ ok: true });
});

// Proactive watcher settings
app.get('/api/proactive', async (req, res) => {
  const settings = await loadProactiveSettings();
  res.json(settings);
});
app.put('/api/proactive/:source', async (req, res) => {
  const source = req.params.source;
  const body = req.body || {};
  const allowed = ['enabled', 'poll_minutes', 'quiet_start', 'quiet_end'];
  const update = {};
  for (const k of allowed) if (k in body) update[k] = body[k];
  await supabaseRequest(`/prism_proactive_settings?source=eq.${source}`, {
    method: 'PATCH',
    headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify(update),
  });
  res.json({ ok: true });
});

// Mode (current personality, owner only)
app.get('/api/mode', async (req, res) => {
  const m = await getMode(OWNER_PHONE);
  res.json({ mode: m, available: Object.keys(MODES) });
});
app.put('/api/mode', async (req, res) => {
  const m = req.body?.mode;
  if (!MODES.hasOwnProperty(m)) return res.status(400).json({ error: 'invalid mode' });
  await setMode(OWNER_PHONE, m);
  res.json({ ok: true, mode: m });
});

// Skills (owner-only CRUD)
app.get('/api/skills', async (req, res) => {
  const list = await listSkills(OWNER_PHONE);
  res.json(list);
});
app.post('/api/skills', async (req, res) => {
  const { name, instructions, description, active } = req.body || {};
  if (!name || !instructions) return res.status(400).json({ error: 'name and instructions required' });
  const ok = await createSkill(OWNER_PHONE, name, instructions, description || '', active !== false);
  res.json({ ok });
});
app.patch('/api/skills/:name', async (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const active = !!req.body?.active;
  await setSkillActive(OWNER_PHONE, name, active);
  res.json({ ok: true });
});
app.delete('/api/skills/:name', async (req, res) => {
  const name = decodeURIComponent(req.params.name);
  await deleteSkill(OWNER_PHONE, name);
  res.json({ ok: true });
});

app.get('/api/podcasts', async (req, res) => {
  const q = req.query.q;
  const cat = req.query.category;
  const pods = q ? await searchPodcasts(q, 30) : await listPodcasts(cat || null, 100);
  res.json(pods);
});
app.post('/api/podcasts', async (req, res) => {
  const ok = await addPodcast(req.body || {});
  res.json({ ok });
});
app.delete('/api/podcasts/:id', async (req, res) => {
  await supabaseRequest(`/prism_podcasts?id=eq.${parseInt(req.params.id)}`, { method: 'DELETE' });
  res.json({ ok: true });
});

app.get('/api/calendar', async (req, res) => {
  try {
    const rows = await supabaseRequest('/prism_events?order=start_at.asc&select=*&start_at=gt.' + new Date(Date.now() - 86400000).toISOString());
    res.json(rows || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/calendar', async (req, res) => {
  const { phone, title, start_at, end_at, location, notes, notify_minutes } = req.body;
  if (!phone || !title || !start_at) return res.status(400).json({ error: 'phone, title, start_at required' });
  const result = await createEvent(phone, { title, start_at, end_at, location, notes, notify_minutes });
  res.json(result || { error: 'failed' });
});
app.delete('/api/calendar/:id', async (req, res) => {
  await deleteEvent(req.params.id);
  res.json({ ok: true });
});

app.get('/api/reminders', (req, res) => {
  res.json(loadReminders());
});

// API: create reminder from dashboard
app.post('/api/reminders', (req, res) => {
  let { phone, message, prompt, type, cron: cronExpr, delayMinutes } = req.body;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  if (!message) return res.status(400).json({ error: 'message/label required' });
  // Clean phone number
  phone = phone.replace(/[^0-9+]/g, '');
  if (!phone.startsWith('+')) phone = '+' + phone;

  if (type === 'recurring') {
    if (!cronExpr) return res.status(400).json({ error: 'cron expression required' });
    const result = scheduleRecurring(phone, message, cronExpr, prompt || null);
    if (!result) return res.status(400).json({ error: 'invalid cron' });
    return res.json({ ok: true, id: result.id });
  } else {
    const fireTime = Date.now() + (parseInt(delayMinutes) || 1) * 60000;
    const result = scheduleOneShot(phone, message, fireTime, prompt || null);
    if (!result) return res.status(400).json({ error: 'failed to schedule' });
    return res.json({ ok: true, id: result.id });
  }
});

// API: cancel reminder
app.delete('/api/reminders/:id', (req, res) => {
  cancelReminder(req.params.id);
  res.json({ ok: true });
});

// API: system stats
app.get('/api/stats', (req, res) => {
  const msgs = loadMessageLog();
  const contacts = new Set(msgs.map(m => m.phone)).size;
  const reminders = loadReminders();
  res.json({
    uptime: process.uptime(),
    totalMessages: msgs.length,
    contacts,
    reminders: reminders.length,
    recurringReminders: reminders.filter(r => r.type === 'recurring').length,
    oneShotReminders: reminders.filter(r => r.type === 'once').length,
  });
});

// API: contacts
app.get('/api/contacts', (req, res) => {
  const contacts = loadContacts();
  const usage = loadUsage();
  const day = todayKey();
  // Attach today's usage to each contact
  const result = {};
  for (const [phone, info] of Object.entries(contacts)) {
    result[phone] = { ...info, usageToday: (usage[day] && usage[day][phone]) || 0 };
  }
  res.json(result);
});

app.post('/api/contacts', async (req, res) => {
  const { phone, name, limit, limitMsg } = req.body;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  let clean = phone.replace(/[^0-9+]/g, '');
  if (!clean.startsWith('+')) clean = '+' + clean;

  // Save to local access-control list
  const contacts = loadContacts();
  contacts[clean] = {
    name: name || '',
    limit: parseInt(limit) || 0,
    limitMsg: limitMsg || '',
    blocked: false,
    added: new Date().toISOString(),
  };
  saveContacts(contacts);

  // ALSO pre-register with Sendblue so their inbound messages are routed (free tier requirement)
  let sendblueRegistered = false;
  try {
    await ensureSendblueContact(clean);
    sendblueRegistered = true;
  } catch (e) {
    console.error('Sendblue pre-register failed:', e.message);
  }

  res.json({ ok: true, sendblueRegistered });
});

app.put('/api/contacts/:phone', (req, res) => {
  const contacts = loadContacts();
  const phone = decodeURIComponent(req.params.phone);
  if (!contacts[phone]) return res.status(404).json({ error: 'not found' });
  const { name, limit, limitMsg, blocked } = req.body;
  if (name !== undefined) contacts[phone].name = name;
  if (limit !== undefined) contacts[phone].limit = parseInt(limit) || 0;
  if (limitMsg !== undefined) contacts[phone].limitMsg = limitMsg;
  if (blocked !== undefined) contacts[phone].blocked = blocked;
  saveContacts(contacts);
  res.json({ ok: true });
});

app.delete('/api/contacts/:phone', (req, res) => {
  const contacts = loadContacts();
  const phone = decodeURIComponent(req.params.phone);
  delete contacts[phone];
  saveContacts(contacts);
  res.json({ ok: true });
});

// API: global facts (owner facts)
app.get('/api/facts', async (req, res) => {
  try {
    const gf = await loadGlobalFacts();
    res.json({ owner: gf.owner_phone, facts: gf.facts || '' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/facts', async (req, res) => {
  try {
    await saveGlobalFacts(req.body.facts || '');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// API: memory (per-contact list, with fact + recent counts)
app.get('/api/memory', async (req, res) => {
  try {
    // Get unique phones from facts table
    const factRows = await supabaseRequest(`/prism_facts?select=phone`) || [];
    const phones = new Set(factRows.map(r => r.phone));
    // Also include any phones with local recent.json
    if (fs.existsSync(MEMORY_DIR)) {
      for (const d of fs.readdirSync(MEMORY_DIR)) {
        if (fs.statSync(path.join(MEMORY_DIR, d)).isDirectory()) {
          phones.add(d.startsWith('+') ? d : '+' + d);
        }
      }
    }
    const result = await Promise.all([...phones].map(async phone => {
      const recent = loadRecent(phone);
      const facts = await loadFacts(phone, 200);
      return { phone, factCount: facts.length, recentCount: recent.length };
    }));
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/memory/:phone', async (req, res) => {
  const phone = decodeURIComponent(req.params.phone);
  const facts = await loadFacts(phone, 200);
  const recent = loadRecent(phone);
  res.json({
    phone,
    facts: facts.map(f => ({ id: f.id, fact: f.fact, category: f.category, importance: f.importance, created_at: f.created_at })),
    recent,
  });
});

app.delete('/api/memory/:phone', async (req, res) => {
  const phone = decodeURIComponent(req.params.phone);
  await clearFacts(phone);
  try { fs.unlinkSync(path.join(contactDir(phone), 'recent.json')); } catch {}
  res.json({ ok: true });
});

// Delete a single fact
app.delete('/api/facts/:id', async (req, res) => {
  await deleteFact(parseInt(req.params.id));
  res.json({ ok: true });
});

// Manually add a fact for a contact (dashboard editing)
app.post('/api/memory/:phone/fact', async (req, res) => {
  const phone = decodeURIComponent(req.params.phone);
  const { fact, category, importance } = req.body;
  if (!fact) return res.status(400).json({ error: 'fact required' });
  await saveFacts(phone, [{ fact, category: category || 'general', importance: importance || 3, source: 'manual' }]);
  res.json({ ok: true });
});

// SSE: live event stream
app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('event: connected\ndata: {}\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// ============================================================
// START
// ============================================================

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n=== Prism ===`);
  console.log(`  API:        ${PUBLIC_URL}`);
  console.log(`  Webhook:    ${PUBLIC_URL}/webhook`);
  console.log(`  Dashboard:  http://localhost:${PORT}`);
  console.log(`  Modes:      chat=sonnet | actions=sonnet+web | greetings=instant`);
  console.log(`  Memory:     structured facts (Supabase) + recent buffer (local)`);
  initReminders();
  startCalendarLoop();
  startProactiveLoop();
  console.log(`  Calendar:   ticking every 60s`);
  console.log(`  Proactive:  watching gmail + github (smart-filtered)`);
  console.log(`  Waiting for messages...\n`);
});

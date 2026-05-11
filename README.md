# Prism — Personal AI Texting Assistant

A self-hosted iMessage AI assistant with persistent memory, custom skills, voice support, calendar, goals, MCP tool integrations (Gmail, GitHub, Spotify, etc.), and a live web dashboard.

Runs locally on a Mac, exposes itself via ngrok, receives iMessages through Sendblue, and falls back to a cloud proxy when the Mac is offline.

## What it does

Text a number → Prism replies. Behind the scenes it can:

- **Chat with you** using Claude Sonnet (or free OpenRouter / NVIDIA cloud models when the Mac is offline)
- **Remember** structured facts about every contact (Mem0-style extraction) plus a private "About You" file for the owner
- **Schedule** one-off reminders, recurring crons, and AI-powered jobs ("every weekday at 7am, summarize Hacker News and email me")
- **Run external tools** via Composio MCP — Gmail, GitHub, YouTube, Reddit, Supabase, remove.bg, Spotify
- **Control Spotify directly** for playlist write operations Composio's wrapper doesn't handle (uses the new Feb 2026 endpoints)
- **Generate images** (Pollinations) and **voice replies** (ElevenLabs TTS) on demand
- **Transcribe voice memos** sent via iMessage (ElevenLabs Scribe)
- **Switch personalities** (`sassy`, `ragebait`, `hype`, `deadpan`, `roast`, `genz`, `formal`, `pirate`, `shakespearean`, default)
- **Run user-created skills** — durable behaviors the user defines via chat ("make a skill that always replies in haiku")
- **Track goals** with deadline-aware nudges (final week → daily check-ins)
- **Watch your inbox + GitHub proactively** — pings you only when something genuinely matters (Claude-filtered)
- **Send a daily morning brief** with weather, inbox scan, tech news, new startups, both-sides politics, and "today's take"
- **Multi-text replies** — quick acknowledgement first ("checking github..."), then the substantive answer

A full web dashboard at `http://localhost:3000` shows live messages, contacts, memory, modes, skills, podcasts, calendar, Spotify state, goals, and connection health.

## Architecture

```
iMessage ⇄ Sendblue ⇄ Supabase Edge Function (cloud proxy)
                              │
                              ├── Mac online?  → ngrok → Express server → Claude CLI (with MCP)
                              └── Mac offline? → OpenRouter / NVIDIA fallback (memory still loaded from Supabase)
```

- **Local Express server** (`index.js`) — main brain when the Mac is up
- **Supabase Edge Function** (`prism-proxy`) — always-online entrypoint that forwards to ngrok or falls back to cloud LLMs
- **Supabase Postgres** — single source of truth for memory, facts, skills, goals, events, podcasts, tokens, etc.
- **Local files** (`data/`, `memory/`) — fast-read cache that mirrors Supabase

## Stack

- Node.js 20+ / Express 5
- Claude Code CLI (`claude -p`) for local AI
- Composio MCP for third-party tool integrations
- Supabase (Postgres + Edge Functions)
- Sendblue for iMessage relay
- ElevenLabs for STT + TTS
- ngrok for public webhook exposure
- Pollinations.ai for image generation
- Open-Meteo, Hacker News, Product Hunt, GitHub Trending, Show HN, DuckDuckGo (all free, no auth)

## Getting started

You'll need accounts/keys for: Sendblue, Anthropic (via Claude Code Max sub or API key), Supabase, ElevenLabs, Composio, ngrok, OpenRouter (free), NVIDIA NIM (free), and your own Spotify Developer App.

```bash
# 1. Clone + install
git clone https://github.com/YOU/AI-Texting-Assistant.git
cd AI-Texting-Assistant
npm install

# 2. Configure secrets
cp .env.example .env
# fill in all the keys
cp .mcp.json.example .mcp.json
# fill in your Composio MCP server URLs

# 3. Set up Supabase tables
# See supabase/migrations or run the schema from this README's "Schema" section

# 4. Wire Sendblue to point at your cloud proxy (or directly at your ngrok URL)

# 5. Run
./start.sh
# starts the server, ngrok tunnel, and caffeinate (so the Mac doesn't sleep)
```

Once running, open `http://localhost:3000` for the dashboard.

## Project layout

```
index.js              Main Express server (~3500 lines, all the logic)
spotify.js            Direct Spotify Web API client (handles writes Composio breaks on)
public/index.html     Single-page dashboard
.env.example          All required env vars
.mcp.json.example     Claude CLI MCP server config
start.sh              Boot script (kill old, start server + ngrok + caffeinate)
data/                 Local state (gitignored — contains user data)
memory/               Per-contact recent message buffer (gitignored)
tmp/                  Generated images, voice files (gitignored)
```

## Data stored in Supabase

| Table | What it holds |
|---|---|
| `prism_memories` | Per-contact recent buffer + (legacy) summary |
| `prism_facts` | Structured facts extracted from conversations |
| `prism_global_facts` | Owner-only "About You" knowledge file |
| `prism_skills` | User-created behaviors that augment the system prompt |
| `prism_modes` | Per-contact personality mode |
| `prism_goals` | Tracked goals with updates + deadline-based nudges |
| `prism_events` | Internal calendar (auto-pings before each event) |
| `prism_podcasts` | Curated podcast database with Spotify deep links |
| `prism_spotify_tokens` | Direct Spotify OAuth tokens (auto-refreshed) |
| `prism_proactive_settings` | Per-source watcher config (gmail/github cadence, quiet hours) |
| `prism_seen_items` | Anti-spam ledger for proactive watchers |
| `prism_cron_fires` | Tracks successful cron fires (powers the missed-fire catchup) |

## Notable patterns

**Tag-based AI ↔ server protocol.** Claude emits structured XML-ish tags in its replies that the server intercepts and acts on:

- `<CRON cron="..." prompt="..." label="...">` — schedule a recurring AI job
- `<EVENT title="..." start="...">` — add a calendar entry
- `<IMAGE prompt="...">` — generate an image, send as MMS
- `<VOICE>spoken text</VOICE>` — generate audio, send as voice memo
- `<REMEMBER>fact</REMEMBER>` — append to global facts (owner only)
- `<FORGET>keyword</FORGET>` — delete matching facts
- `<MODE>sassy</MODE>` — switch personality mode
- `<SKILL_CREATE name="..." instructions="...">` — create a custom skill
- `<GOAL name="..." deadline="..." description="...">` — start tracking a goal
- `<GOAL_UPDATE name="..." note="...">` — log progress on a goal
- `<GOAL_DONE name="..." status="done|abandoned">` — close a goal
- `<TOOL action="..." args="...">` — fire-and-forget Composio call

The server strips all tags before sending the reply to the user.

**Multi-text quick acks.** Most non-trivial messages get an instant `"checking github..."` ack within ~150ms while Claude works in the background, then the substantive reply lands. Feels like a real text conversation.

**Mem0-style fact extraction.** After every conversation turn the server runs a small Claude call (haiku-style) to extract durable facts as `{fact, category, importance 1-5}`. Facts are reloaded into the prompt context (top 30 by importance + recency) on the next turn. Includes a `<FORGET>` tag for corrections.

**Catchup safety net.** Every recurring cron records a `last_fired` row in Supabase only after a successful send. A background tick every 5 min looks for missed fires (Mac slept, process crashed) within an 18-hour window and replays them.

**Cloud parity.** The Supabase Edge Function loads the same memory, facts, skills, mode, and curated podcast database from Supabase that the Mac uses, so cloud-mode replies feel consistent with on-Mac replies.

## Commands (text these to Prism)

| Command | Effect |
|---|---|
| `/help` | Full command list |
| `/model` | Switch primary AI model (Claude / OpenRouter / NVIDIA) |
| `/mode <name>` | Switch personality (`sassy`, `ragebait`, `hype`, `deadpan`, `roast`, `genz`, `formal`, `pirate`, `shakespearean`, `default`) |
| `/skills` `/skill add <name>: <instructions>` `/skill on <name>` `/skill off <name>` | Custom behavior management |
| `/goals` `/goal done <name>` `/goal abandon <name>` | Goal tracking |
| `/events` | Upcoming calendar events |
| `/reminders` `/cancel <name>` | One-off + recurring reminders |
| `/crons` | Recurring AI jobs |
| `/podcasts [query]` | Search curated podcast DB |
| `/hn [query]` `/showhn` `/ph` `/trending [lang]` | Tech news + new launches |
| `/weather` | Local weather summary |
| `/connections` | All integrations + status |
| `/memory` `/facts` | What Prism remembers about you |
| `/screenshot` `/play` `/pause` `/skip` `/clipboard` `/copy <text>` | Mac control |
| `/image <description>` `/voice <text>` | Generate image / voice on demand |
| `/allow` `/unallow` | Whether non-contacts can text Prism |

## Notes / caveats

- **Sendblue free tier** caps at 10 verified contacts. Each new sender is auto-added (the proxy POSTs to `/api/v2/contacts`) but the cap is real.
- **Spotify writes need your own Developer App** registered in dev mode (Spotify removed the path for individual developers to request quota extension in May 2025). The owner must have Spotify Premium and add their Spotify email to the app's allowlist.
- **Composio** is doing some lifting. The MCP server URL changes whenever you edit which toolkits are included.
- The Mac OAuth path is local-only — true offline (Mac fully shut down) replies fall back to OpenRouter free models in the cloud proxy.

## License

MIT — do whatever, attribution appreciated.

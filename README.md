# mimir

A personal AI assistant that lives in Telegram. It runs on a Cloudflare Worker, remembers things in D1, thinks with Workers AI, and asks before it does anything that leaves the chat.

No server. No API key. No monthly bill. It stays up because Cloudflare runs it, not because a box somewhere is awake.

```
Telegram  ──webhook──▶  Worker  ──▶  agent loop  ──▶  Workers AI
                          │              │
                          │              └──▶  tools (weather, search, news, memory, reminders)
                          └──▶  D1 (messages, notes, reminders, approvals, usage)

cron (*/5 min)  ──▶  due reminders  +  one morning digest a day
```

## What it can do

Say these to it in Telegram:

- `remind me to call home at 9pm` - fires later, from the cron, even if the chat is closed
- `what is the weather today` - Open-Meteo, no key
- `search for the cloudflare workers free tier limits` - DuckDuckGo, falls back to Wikipedia
- `what's happening with AI internships in India` - Google News RSS
- `remember my semester exam starts on 5 January` - saved in D1 and put in front of the model on every later turn
- `read this https://...` - fetches the page and answers from it
- `/digest` - the morning briefing on demand
- `/status` - model, calls today, tokens, notes, reminders

Everything that changes something outside the chat (`post_json`, `wipe_memory`) stops and shows an **Approve / Deny** card first. The card expires in 30 minutes, a denied or expired action runs nothing, and a second tap on an old card is ignored.

## The pieces

| Piece | What it does |
| --- | --- |
| `src/index.js` | Worker entry: `/telegram` webhook, `/health`, and the `scheduled()` cron handler |
| `src/agent.js` | The loop: system prompt, history, model call, tool dispatch, approval cards, commands |
| `src/model.js` | One `complete()` over Workers AI, with Gemini as a fallback if the daily neurons run out |
| `src/tools/` | 14 tools. Every tool is a plain object: `{ name, description, parameters, run }` |
| `src/scheduler.js` | Due reminders every 5 minutes, plus the morning digest once a day |
| `src/db.js` | The only place that touches D1 |
| `src/time.js` | Timezone math with `Intl`, and the parser behind "in 20m" / "tomorrow 9am" |
| `schema.sql` | 6 tables: messages, notes, reminders, pending_actions, settings, usage_log |

The tools the model can call: `now`, `weather`, `web_search`, `news`, `read_url`, `remember`, `recall`, `forget`, `remind`, `list_reminders`, `cancel_reminder`, `status`, `post_json` (gated), `wipe_memory` (gated).

## Run it

You need Node 20 or newer, a Cloudflare account (free), and Telegram.

**1. Make a bot.** Message [@BotFather](https://t.me/BotFather), send `/newbot`, pick a name and a username ending in `bot`. Copy the token it gives you.

**2. Install.**

```bash
git clone https://github.com/MithunSidhaarth/mimir.git
cd mimir
npm install
npx wrangler login
```

**3. Create the database.**

```bash
npx wrangler d1 create mimir
```

It prints a `database_id`. Paste it into `wrangler.toml` where it says `REPLACE_WITH_YOUR_D1_DATABASE_ID`, then create the tables:

```bash
npm run db:init
```

**4. Add the secrets.**

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN      # the BotFather token
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET # any long random string, e.g. openssl rand -hex 24
```

**5. Deploy.**

```bash
npm run deploy
```

Wrangler prints the URL, something like `https://mimir.your-name.workers.dev`.

**6. Point Telegram at it.**

```bash
TELEGRAM_BOT_TOKEN=... WORKER_URL=https://mimir.your-name.workers.dev \
TELEGRAM_WEBHOOK_SECRET=... ./scripts/set-webhook.sh
```

**7. Talk to it.** Open your bot, send `/start`. The first chat to talk to it becomes the owner, and every other chat gets turned away. If you want to pin that down, set `OWNER_CHAT_ID` as a secret with your numeric id.

That is the whole run order. The cron is already in `wrangler.toml`, so reminders and the digest start working as soon as the Worker is deployed.

## Free tier, in numbers

| | Free allowance | What mimir uses |
| --- | --- | --- |
| Workers requests | 100,000/day | one per message, plus 288 cron fires a day |
| D1 storage | 5 GB | a few KB per conversation |
| D1 rows read | 5,000,000/day | ~30 per message |
| Workers AI | 10,000 neurons/day | roughly 40-70 back-and-forth turns on the default model |

The default model is `@cf/openai/gpt-oss-120b` (128k context, function calling). Swap it in `wrangler.toml`: `@cf/meta/llama-3.3-70b-instruct-fp8-fast` is the other one with solid tool calling. If the daily neuron budget runs out, set a `GEMINI_API_KEY` secret and `src/model.js` falls back to Gemini's free tier automatically.

`/status` shows the calls and tokens used today, so the budget is visible instead of a surprise.

## Notes on the design

**Webhook, not polling.** A polling bot needs a process that never stops, which means a server. A webhook wakes the Worker only when a message arrives, so the free tier covers it and there is nothing to keep alive.

**Answer Telegram first, think afterwards.** The webhook returns `200` immediately and does the model work in `ctx.waitUntil`, so Telegram never retries a slow turn.

**The tool loop is capped at 4 rounds.** Enough for search → read → answer, and it stops a confused model from spinning.

**Approval is stored, not just shown.** The pending action is a row in D1 with an expiry, so a tap can be checked, expired, or ignored long after the message scrolled away. The tool only runs on the tap.

**Tool-call parsing is defensive.** Workers AI models return tool calls in slightly different shapes. `src/model.js` normalises them, so switching models does not break the loop.

**The digest has a fallback.** If the model call fails, the briefing still goes out from a plain template with the weather and headlines.

## Tests

```bash
npm test
```

15 tests, no account and no network needed. They run the real Worker code against a D1 stand-in backed by `node:sqlite`, a scripted model, and a local server that speaks the Telegram Bot API. They cover the tool loop, owner claiming, reminders firing on the cron, the digest going out once, and the approval gate: deny, approve, second tap, and expiry.

## Layout

```
src/
  index.js      worker entry (fetch + scheduled)
  agent.js      conversation loop, commands, approval cards
  model.js      Workers AI + Gemini fallback
  telegram.js   Bot API calls, message splitting
  scheduler.js  reminders, morning digest
  db.js         D1 helpers
  time.js       timezone helpers and "when" parser
  tools/        one file per group of tools
schema.sql
scripts/set-webhook.sh
test/run.js
wrangler.toml
```

MIT.

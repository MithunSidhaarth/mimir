# mimir

A personal AI assistant that lives in WhatsApp and Telegram. It runs on one Cloudflare Worker, remembers things in D1, thinks with Workers AI, and asks before it does anything that leaves the chat.

No server, no API key, no monthly bill. It stays up because Cloudflare runs it, not because a box somewhere is awake.

```
WhatsApp Cloud API ──webhook──┐
                              ├─▶ Worker ─▶ agent loop ─▶ Workers AI
Telegram Bot API ───webhook───┘                 │
                                                └─▶ tools (weather, search, news, memory, reminders)

cron (*/5 min) ─▶ due reminders + one morning digest a day
```

Both channels talk to the same assistant: one memory, one set of tools, one approval gate. Whichever channel he last spoke on is where reminders and the digest arrive.

## What it can do

Say these to it:

- `remind me to call home at 9pm` - fires later from the cron, even if the chat is closed
- `what is the weather today` - Open-Meteo, no key
- `search for the cloudflare workers free tier limits` - DuckDuckGo, falls back to Wikipedia
- `what's happening with AI internships in India` - Google News RSS
- `remember my semester exam starts on 5 January` - saved in D1 and put in front of the model on every later turn
- `read this https://...` - fetches the page and answers from it
- `/digest` - the morning briefing on demand
- `/status` - model, channel, calls today, tokens, notes

Everything that changes something outside the chat (`post_json`, `wipe_memory`) stops and asks first: **Approve / Deny** buttons on Telegram, a plain **YES / NO** reply on WhatsApp. The request expires in 30 minutes, a denied or expired one runs nothing, and a second answer on an old request is ignored.

## The pieces

| Piece | What it does |
| --- | --- |
| `src/index.js` | Worker entry: the two webhooks, `/health`, and the `scheduled()` cron handler |
| `src/agent.js` | The loop: system prompt, history, model call, tool dispatch, approvals, commands |
| `src/channels/telegram.js` | Bot API calls, message splitting, inline buttons |
| `src/channels/whatsapp.js` | Meta webhook signature check, Cloud API sends |
| `src/model.js` | One `complete()` over Workers AI, with Gemini as a fallback if the daily neurons run out |
| `src/tools/` | 14 tools. Every tool is a plain object: `{ name, description, parameters, run }` |
| `src/scheduler.js` | Due reminders every 5 minutes, plus the morning digest once a day |
| `src/db.js` | The only place that touches D1 |
| `src/time.js` | Timezone math with `Intl`, and the parser behind "in 20m" / "tomorrow 9am" |
| `schema.sql` | 7 tables: messages, notes, reminders, pending_actions, settings, usage_log, inbound_ids |

Conversations are keyed by channel, so `telegram:123456789` and `whatsapp:919344673908` are separate threads with one shared memory of notes and reminders.

The tools the model can call: `now`, `weather`, `web_search`, `news`, `read_url`, `remember`, `recall`, `forget`, `remind`, `list_reminders`, `cancel_reminder`, `status`, `post_json` (gated), `wipe_memory` (gated).

## Run it

You need Node 20 or newer, a Cloudflare account (free), and a way to send messages: a Telegram bot, a WhatsApp test number, or both.

**1. Install and log in.**

```bash
git clone https://github.com/MithunSidhaarth/mimir.git
cd mimir
npm install
npx wrangler login
```

**2. Create the database.**

```bash
npx wrangler d1 create mimir
```

It prints a `database_id`. Paste it into `wrangler.toml`, then create the tables:

```bash
npm run db:init
```

**3. Deploy.**

```bash
npm run deploy
```

Wrangler prints the URL, something like `https://mimir.your-name.workers.dev`.

### Telegram

1. Message [@BotFather](https://t.me/BotFather), send `/newbot`, pick a name and a username ending in `bot`. Copy the token.
2. ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN      # the BotFather token
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET # any long random string
   ```
3. Point Telegram at the worker:
   ```bash
   TELEGRAM_BOT_TOKEN=... WORKER_URL=https://mimir.your-name.workers.dev \
   TELEGRAM_WEBHOOK_SECRET=... ./scripts/set-webhook.sh
   ```
4. Send `/start`. The first chat to talk to it becomes the owner; every other chat is ignored.

### WhatsApp

The free route is the test number that comes with a Meta developer app. No card, nothing purchased, and no new phone number: you message the test number from your own WhatsApp and it replies to you.

1. Create an app at [developers.facebook.com](https://developers.facebook.com/apps), type **Business**, then add the **WhatsApp** product. Meta creates a test number and a WhatsApp Business Account for it.
2. In **WhatsApp > API setup**, add your own number under **To** as a recipient. Meta only delivers to numbers on that list, and that list is the whole allowlist.
3. Copy three things from that page and one from **App settings > Basic**:
   - **Phone number ID** (the test number's id, not the phone number)
   - the **temporary access token** (24 hours, fine for a first run)
   - **App secret** (App settings > Basic)
4. Set them, plus a verify token you invent:
   ```bash
   npx wrangler secret put WHATSAPP_PHONE_NUMBER_ID
   npx wrangler secret put WHATSAPP_TOKEN
   npx wrangler secret put WHATSAPP_APP_SECRET
   npx wrangler secret put WHATSAPP_VERIFY_TOKEN   # any string; you type the same one in Meta
   npx wrangler secret put WHATSAPP_OWNER          # your number, digits only: 919344673908
   ```
5. Register the webhook. Either open **WhatsApp > Configuration**, set the callback URL to
   `https://mimir.your-name.workers.dev/whatsapp`, paste the verify token and subscribe to
   **messages**, or do the same thing over the Graph API:

   ```bash
   WHATSAPP_APP_ID=... WHATSAPP_APP_SECRET=... WORKER_URL=https://mimir.your-name.workers.dev \
   WHATSAPP_VERIFY_TOKEN=... ./scripts/subscribe-whatsapp.sh
   ```
6. Message the test number from your own WhatsApp.

`WHATSAPP_OWNER` is the only number the bot answers on WhatsApp. Anyone else who finds the test number gets silence.

Two limits worth knowing: the temporary token expires after 24 hours, and free-form replies are allowed inside a 24-hour window after your last message. For something that runs for months, create a system user in a Meta Business account and use its permanent token instead of the temporary one.

## Free tier, in numbers

| | Free allowance | What mimir uses |
| --- | --- | --- |
| Workers requests | 100,000/day | one per message, plus 288 cron fires a day |
| D1 storage | 5 GB | a few KB per conversation |
| D1 rows read | 5,000,000/day | ~30 per message |
| Workers AI | 10,000 neurons/day | roughly 40-70 back-and-forth turns on the default model |
| WhatsApp Cloud API | free test number | the 24-hour service window covers a chat with yourself |

The default model is `@cf/openai/gpt-oss-120b` (128k context, function calling). Swap it in `wrangler.toml`: `@cf/meta/llama-3.3-70b-instruct-fp8-fast` is the other one with solid tool calling. If the daily neuron budget runs out, set a `GEMINI_API_KEY` secret and `src/model.js` falls back to Gemini's free tier automatically.

`/status` shows the calls and tokens used today, so the budget is visible instead of a surprise.

## Notes on the design

**Webhooks, not polling.** A polling bot needs a process that never stops, which means a server. Webhooks wake the Worker only when a message arrives, so the free tier covers it and there is nothing to keep alive.

**Answer the platform first, think afterwards.** Both webhooks return `200` immediately and do the model work in `ctx.waitUntil`, so neither Meta nor Telegram retries a slow turn.

**One assistant, two transports.** `src/channels/` is the only place that knows what Telegram or WhatsApp looks like. The agent, tools, memory and approvals never check which channel they are on; they just get a chat key.

**WhatsApp webhooks are verified, not trusted.** Every POST is checked against `X-Hub-Signature-256` with the app secret before a single byte is parsed, and repeated deliveries are dropped by message id.

**Approval is stored, not just shown.** The pending action is a row in D1 with an expiry, so a tap or a "yes" can be checked, expired, or ignored long after the message scrolled away. The tool only runs on the answer.

**Tool-call parsing is defensive.** Workers AI models return tool calls in slightly different shapes. `src/model.js` normalises them, so switching models does not break the loop.

**The digest has a fallback.** If the model call fails, the briefing still goes out from a plain template with the weather and headlines.

## Tests

```bash
npm test
```

22 tests, no account and no network needed. They run the real Worker code against a D1 stand-in backed by `node:sqlite`, a scripted model, and a local server that speaks both the Telegram Bot API and the WhatsApp Graph API. They cover the tool loop, owner gating on both channels, the WhatsApp verify handshake and signature check, duplicate webhook deliveries, reminders firing on the cron, the digest going out once, and the approval gate on both channels: deny, approve, second tap, expiry.

## Layout

```
src/
  index.js            worker entry (fetch + scheduled)
  agent.js            conversation loop, commands, approvals
  model.js            Workers AI + Gemini fallback
  channels/
    index.js          chat keys, send-to-a-channel
    telegram.js       Bot API calls, message splitting
    whatsapp.js       signature check, Graph API sends
  scheduler.js        reminders, morning digest
  db.js               D1 helpers
  time.js             timezone helpers and "when" parser
  tools/              one file per group of tools
schema.sql
scripts/set-webhook.sh
scripts/subscribe-whatsapp.sh
test/run.js
wrangler.toml
```

MIT.

#!/usr/bin/env bash
# Point Telegram at the deployed Worker. Run once after the first deploy.
#
#   TELEGRAM_BOT_TOKEN=123:abc WORKER_URL=https://mimir.you.workers.dev \
#   TELEGRAM_WEBHOOK_SECRET=some-random-string ./scripts/set-webhook.sh
set -euo pipefail

: "${TELEGRAM_BOT_TOKEN:?set TELEGRAM_BOT_TOKEN}"
: "${WORKER_URL:?set WORKER_URL, e.g. https://mimir.your-name.workers.dev}"
: "${TELEGRAM_WEBHOOK_SECRET:?set TELEGRAM_WEBHOOK_SECRET}"

curl -sS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H 'content-type: application/json' \
  -d "{\"url\":\"${WORKER_URL%/}/telegram\",\"secret_token\":\"${TELEGRAM_WEBHOOK_SECRET}\",\"allowed_updates\":[\"message\",\"callback_query\"]}"
echo
curl -sS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
echo

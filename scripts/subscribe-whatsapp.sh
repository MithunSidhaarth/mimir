#!/usr/bin/env bash
# Register the WhatsApp webhook for a Meta app without clicking through the
# dashboard. Uses the app access token (app_id|app_secret).
#
#   WHATSAPP_APP_ID=1234 WHATSAPP_APP_SECRET=abc WORKER_URL=https://mimir.x.workers.dev \
#   WHATSAPP_VERIFY_TOKEN=the-same-string ./scripts/subscribe-whatsapp.sh
set -euo pipefail

: "${WHATSAPP_APP_ID:?set WHATSAPP_APP_ID}"
: "${WHATSAPP_APP_SECRET:?set WHATSAPP_APP_SECRET}"
: "${WORKER_URL:?set WORKER_URL, e.g. https://mimir.your-name.workers.dev}"
: "${WHATSAPP_VERIFY_TOKEN:?set WHATSAPP_VERIFY_TOKEN}"

curl -sS -X POST "https://graph.facebook.com/v21.0/${WHATSAPP_APP_ID}/subscriptions" \
  --data-urlencode "object=whatsapp_business_account" \
  --data-urlencode "callback_url=${WORKER_URL%/}/whatsapp" \
  --data-urlencode "verify_token=${WHATSAPP_VERIFY_TOKEN}" \
  --data-urlencode "fields=messages" \
  --data-urlencode "access_token=${WHATSAPP_APP_ID}|${WHATSAPP_APP_SECRET}"
echo
curl -sS "https://graph.facebook.com/v21.0/${WHATSAPP_APP_ID}/subscriptions?access_token=${WHATSAPP_APP_ID}|${WHATSAPP_APP_SECRET}"
echo

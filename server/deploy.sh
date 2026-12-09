#!/bin/bash
# Build the board server on Cloud Build and deploy it to Cloud Run.
# One instance only: boards live in its memory, and every painter on a
# board must reach the same process.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/google-cloud-sdk/bin:$PATH"

PROJECT=puddle-primbs
REGION=northamerica-northeast2
SERVICE=puddle-server
ORIGINS="${PUDDLE_ORIGINS:-https://apps.primbs.ca}"

gcloud run deploy "$SERVICE" \
  --project="$PROJECT" --region="$REGION" \
  --source=. \
  --allow-unauthenticated \
  --max-instances=1 --min-instances=0 \
  --concurrency=1000 --timeout=3600 \
  --cpu=1 --memory=512Mi \
  --session-affinity \
  --set-env-vars="^@^PUDDLE_ORIGINS=$ORIGINS" \
  --quiet

URL=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" --format='value(status.url)')
echo "Board server: ${URL/https:/wss:}"

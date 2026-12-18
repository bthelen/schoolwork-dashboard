#!/usr/bin/env bash
# One-shot setup + deploy to Cloud Run. Safe to re-run: every step is idempotent.
#
# Required env:  PROJECT_ID
# Optional env:  REGION (default us-central1), SERVICE (default schoolwork-dashboard)
#
#   PROJECT_ID=my-project ./scripts/deploy.sh
set -euo pipefail

: "${PROJECT_ID:?set PROJECT_ID}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-schoolwork-dashboard}"
BUCKET="${PROJECT_ID}-${SERVICE}-data"
SA_NAME="${SERVICE}-run"
SA="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

g() { gcloud --project "$PROJECT_ID" "$@"; }

# Newly created service accounts (and the default compute SA on fresh projects) can take a few
# seconds to appear and propagate to GCS / Secret Manager / IAM.
wait_sa() {
  local sa="$1"
  for _ in $(seq 1 15); do
    g iam service-accounts describe "$sa" >/dev/null 2>&1 && return 0
    sleep 2
  done
  echo "Timed out waiting for service account $sa to become available" >&2
  return 1
}

retry() {
  local attempt=1
  until "$@"; do
    if [ "$attempt" -ge 5 ]; then return 1; fi
    attempt=$((attempt + 1))
    sleep 3
  done
}

echo "==> Enabling APIs"
g services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com storage.googleapis.com compute.googleapis.com iam.googleapis.com

echo "==> Service account"
if ! g iam service-accounts describe "$SA" >/dev/null 2>&1; then
  g iam service-accounts create "$SA_NAME" --display-name "$SERVICE runtime"
  wait_sa "$SA"
fi

echo "==> Snapshot bucket gs://$BUCKET"
g storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 || \
  g storage buckets create "gs://$BUCKET" --location "$REGION" --uniform-bucket-level-access --public-access-prevention
# Auto-expire cached snapshots after 7 days of inactivity
LIFECYCLE_FILE="$(mktemp)"
trap 'rm -f "$LIFECYCLE_FILE"' EXIT
printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":7}}]}\n' > "$LIFECYCLE_FILE"
g storage buckets update "gs://$BUCKET" --lifecycle-file="$LIFECYCLE_FILE" >/dev/null
retry g storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" --role roles/storage.objectAdmin >/dev/null

echo "==> Secrets"
# keep the existing session secret on re-runs so users stay logged in
if ! g secrets describe session-secret >/dev/null 2>&1; then
  printf %s "$(openssl rand -hex 32)" | g secrets create session-secret --data-file=- >/dev/null
fi
retry g secrets add-iam-policy-binding session-secret --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor >/dev/null

# `gcloud run deploy --source` builds with the project's default compute service account, which needs
# these roles to build from source and deploy. Adding an existing binding is a no-op.
echo "==> Build permissions for the default compute service account"
PROJECT_NUMBER="$(g projects describe "$PROJECT_ID" --format 'value(projectNumber)')"
BUILD_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
wait_sa "$BUILD_SA"
for role in roles/run.sourceDeveloper roles/serviceusage.serviceUsageConsumer; do
  retry g projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$BUILD_SA" --role "$role" --condition=None >/dev/null
done
retry g iam service-accounts add-iam-policy-binding "$SA" --member "serviceAccount:$BUILD_SA" --role roles/iam.serviceAccountUser >/dev/null

echo "==> Build and deploy"
# --max-instances 1: keeps per-account refresh locks in memory and caps cost.
# --no-cpu-throttling: background scrapes run after the response, so CPU must stay allocated.
#   The instance still scales to zero when idle.
g run deploy "$SERVICE" \
  --quiet \
  --source . \
  --region "$REGION" \
  --service-account "$SA" \
  --allow-unauthenticated \
  --min-instances 0 --max-instances 1 \
  --memory 512Mi --cpu 1 --no-cpu-throttling --cpu-boost \
  --timeout 300 --concurrency 40 \
  --set-env-vars "NODE_ENV=production,SNAPSHOT_BUCKET=${BUCKET}" \
  --set-secrets "SESSION_SECRET=session-secret:latest"

URL="$(g run services describe "$SERVICE" --region "$REGION" --format 'value(status.url)')"
echo
echo "Deployed: $URL"

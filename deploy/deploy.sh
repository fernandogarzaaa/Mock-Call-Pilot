#!/usr/bin/env bash
# Deploy the mock-call pilot to Cloud Run. Usage: deploy.sh PROJECT REGION MODE
# Secret values come from the variables named in SECRETS below; one already stored in Secret
# Manager can be left unset. SERVICE, BUCKET and MIN_INSTANCES can be set to reuse what exists.
# This script creates and updates things; it never deletes anything.
set -euo pipefail

usage() {
  echo "usage: deploy.sh PROJECT REGION MODE   (MODE is live or demo)" >&2
  exit 2
}

[ "$#" -eq 3 ] || usage
PROJECT=$1
REGION=$2
MODE=$3

# These values end up in resource names and a JSON file, so refuse anything unexpected.
printf '%s' "$PROJECT" | grep -Eq '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' || usage
printf '%s' "$REGION" | grep -Eq '^[a-z]+-[a-z]+[0-9]+$' || usage
case "$MODE" in live | demo) ;; *) usage ;; esac

cd "$(dirname "$0")/.."

SERVICE=${SERVICE:-mock-call-pilot}
SA_NAME=mock-call-run
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"
BUCKET=${BUCKET:-"$PROJECT-mock-call-sessions"}
MIN_INSTANCES=${MIN_INSTANCES:-0}
VOICE_HARNESS_DEFINITIONS=${VOICE_HARNESS_DEFINITIONS:-}
COMMIT=${GIT_COMMIT:-$(git rev-parse HEAD 2>/dev/null || true)}
PILOT_CONFIG=${PILOT_CONFIG:-config/pilot.json}
RETRY_DELAY=${RETRY_DELAY:-5}
SECRETS="ANTHROPIC_API_KEY DEEPGRAM_API_KEY GROQ_API_KEY ACCESS_CODE ADMIN_CODE SPEECH_SECRET REVIEWER_GRANT_SECRET"

# IAM changes can lag a freshly created resource, so retry a few times before giving up.
retry() {
  attempt=1
  until "$@"; do
    if [ "$attempt" -ge 5 ]; then
      echo "failed after $attempt attempts: $*" >&2
      return 1
    fi
    attempt=$((attempt + 1))
    sleep "$RETRY_DELAY"
  done
}

# Value of the env var named by $1, or empty. The name comes from SECRETS above, never from input.
env_value() {
  eval "printf '%s' \"\${$1:-}\""
}

# Read retention before touching anything, so a live deploy with the gap open changes nothing.
RETENTION=$(node -p 'JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).gaps.retentionDays)' "$PILOT_CONFIG")
if [ "$RETENTION" = "null" ]; then
  if [ "$MODE" = "live" ]; then
    echo "gaps.retentionDays in $PILOT_CONFIG is null; MODE=live will not deploy without it" >&2
    exit 1
  fi
  echo "warning: gaps.retentionDays is null, so the bucket gets no deletion rule" >&2
elif ! printf '%s' "$RETENTION" | grep -Eq '^[1-9][0-9]*$'; then
  echo "gaps.retentionDays in $PILOT_CONFIG must be null or a positive whole number, got: $RETENTION" >&2
  exit 1
fi

if [ "$MODE" = "live" ] && [ -z "$VOICE_HARNESS_DEFINITIONS" ]; then
  echo "VOICE_HARNESS_DEFINITIONS is not set; copy the value the current site uses" >&2
  exit 1
fi
printf '%s' "$MIN_INSTANCES" | grep -Eq '^[01]$' || { echo "MIN_INSTANCES must be 0 or 1" >&2; exit 1; }

echo "1/8 enabling APIs"
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  iamcredentials.googleapis.com \
  --project "$PROJECT"

echo "2/8 secrets"
missing=""
for name in $SECRETS; do
  if [ -z "$(env_value "$name")" ] && ! gcloud secrets describe "$name" --project "$PROJECT" >/dev/null 2>&1; then
    missing="$missing $name"
  fi
done
if [ -n "$missing" ]; then
  echo "missing and not yet stored in Secret Manager:$missing" >&2
  exit 1
fi
for name in $SECRETS; do
  if ! gcloud secrets describe "$name" --project "$PROJECT" >/dev/null 2>&1; then
    gcloud secrets create "$name" --replication-policy automatic --project "$PROJECT"
  fi
  if [ -n "$(env_value "$name")" ]; then
    env_value "$name" | gcloud secrets versions add "$name" --data-file=- --project "$PROJECT"
  fi
done

echo "3/8 service account $SA"
if ! gcloud iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" --display-name "Mock call pilot" --project "$PROJECT"
fi
retry gcloud iam service-accounts add-iam-policy-binding "$SA" \
  --member "serviceAccount:$SA" --role roles/iam.serviceAccountTokenCreator \
  --project "$PROJECT" >/dev/null
for name in $SECRETS; do
  retry gcloud secrets add-iam-policy-binding "$name" \
    --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor \
    --project "$PROJECT" >/dev/null
done

echo "4/8 build permission for the default compute service account"
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT" --format 'value(projectNumber)')
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member "serviceAccount:$PROJECT_NUMBER-compute@developer.gserviceaccount.com" \
  --role roles/run.builder --condition=None >/dev/null

echo "5/8 bucket gs://$BUCKET"
if ! gcloud storage buckets describe "gs://$BUCKET" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://$BUCKET" --project "$PROJECT" --location "$REGION" \
    --uniform-bucket-level-access --public-access-prevention
else
  gcloud storage buckets update "gs://$BUCKET" --project "$PROJECT" \
    --uniform-bucket-level-access --public-access-prevention
fi
retry gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" \
  --member "serviceAccount:$SA" --role roles/storage.objectUser \
  --project "$PROJECT" >/dev/null

echo "6/8 retention"
if [ "$RETENTION" != "null" ]; then
  LIFECYCLE=$(mktemp "${TMPDIR:-/tmp}/mock-call-lifecycle.XXXXXX")
  trap 'rm -f "$LIFECYCLE"' EXIT
  # Only what a call leaves behind. The interview definitions live in this bucket too and stay.
  printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":%s,"matchesPrefix":["sessions/","reliability/uploads/","reliability/feedback/","reliability/scoring/","reliability/finals/","reliability/starts/"]}}]}\n' "$RETENTION" >"$LIFECYCLE"
  gcloud storage buckets update "gs://$BUCKET" --lifecycle-file="$LIFECYCLE" --project "$PROJECT"
fi

echo "7/8 deploying $SERVICE"
SECRET_FLAGS=""
for name in $SECRETS; do SECRET_FLAGS="$SECRET_FLAGS${SECRET_FLAGS:+,}$name=$name:latest"; done
# One server, because dropped-line tracking and request limits live in its memory. Its CPU stays
# on between requests, because scoring carries on after a call's last answer has gone out.
gcloud run deploy "$SERVICE" --source . --region "$REGION" --project "$PROJECT" \
  --service-account "$SA" \
  --allow-unauthenticated --concurrency 40 --min-instances "$MIN_INSTANCES" --max-instances 1 \
  --no-cpu-throttling \
  --set-env-vars "^@^MODE=$MODE@STORAGE=gcs@BUCKET=$BUCKET@STT=deepgram@TTS=deepgram@PROSPECT=generative@VOICE_HARNESS_DEFINITIONS=$VOICE_HARNESS_DEFINITIONS@GIT_COMMIT=$COMMIT" \
  --set-secrets "$SECRET_FLAGS" \
  --quiet

echo "8/8 checking the public URL"
URL=$(gcloud run services describe "$SERVICE" --region "$REGION" --project "$PROJECT" --format 'value(status.url)')
status=000
for attempt in 1 2 3; do
  status=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 "$URL/ready" || true)
  [ "$status" = "200" ] && break
  [ "$attempt" -lt 3 ] && sleep "$RETRY_DELAY"
done
if [ "$status" = "403" ]; then
  echo "$URL/ready answered 403: the public (allUsers) binding was refused." >&2
  echo "Usually the organization policy iam.allowedPolicyMemberDomains blocks it." >&2
  echo "The service is deployed but candidates and reviewers cannot reach it." >&2
  exit 1
fi
if [ "$status" != "200" ]; then
  echo "$URL/ready answered $status, expected 200" >&2
  exit 1
fi
echo "deployed: $URL"

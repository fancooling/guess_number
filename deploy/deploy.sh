#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
APP_DIR="${ROOT_DIR}/guess-number-app"

PROJECT_ID="${GCP_PROJECT_ID:-home-cloud-470623}"
REGION="${GCP_REGION:-us-west1}"
SERVICE_NAME="${CLOUD_RUN_SERVICE:-guessnumber-api}"
JWT_SECRET_NAME="${JWT_SECRET_NAME:-guessnumber-jwt-secret}"
ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-https://home-cloud-470623.web.app,https://home-cloud-470623.firebaseapp.com,https://guessnumber.sparkservos.org,https://guessnumber.flamebots.org}"

usage() {
  cat <<EOF
Usage: ./deploy/deploy.sh [OPTION]

Deploys Guess Number Game to Google Cloud Run and Firebase.

Options:
  (no flag)   Full deploy: Firestore rules/indexes, Cloud Run API, Angular build + Firebase Hosting
  --api       Deploy Cloud Run API (${SERVICE_NAME}) only
  --hosting   Build Angular production bundle and deploy Firebase Hosting only
  --rules     Deploy Firestore rules and indexes only
  --auth      Deploy Firebase Auth configuration only
  -h, --help  Show this help message

Environment overrides:
  GCP_PROJECT_ID     (default: ${PROJECT_ID})
  GCP_REGION         (default: ${REGION})
  CLOUD_RUN_SERVICE  (default: ${SERVICE_NAME})
  JWT_SECRET_NAME    (default: ${JWT_SECRET_NAME})
  ALLOWED_ORIGINS    (comma-separated CORS origins)
  FIREBASE_API_KEY   (required for --hosting unless set in env/.prod.env)
EOF
}

deploy_rules() {
  echo "==> Deploying Firestore rules and indexes to ${PROJECT_ID}..."
  (
    cd "${ROOT_DIR}"
    npx -y firebase-tools@latest deploy \
      --only firestore:rules,firestore:indexes \
      --project="${PROJECT_ID}" \
      --non-interactive
  )
}

deploy_auth() {
  echo "==> Deploying Firebase Auth configuration to ${PROJECT_ID}..."
  (
    cd "${ROOT_DIR}"
    npx -y firebase-tools@latest deploy \
      --only auth \
      --project="${PROJECT_ID}" \
      --non-interactive
  )
}

deploy_api() {
  echo "==> Deploying Cloud Run service ${SERVICE_NAME} (${REGION}, project ${PROJECT_ID})..."
  local extra_flags=()
  if [[ -n "${CLOUDSDK_AUTH_ACCESS_TOKEN:-}" || -n "${CLOUDSDK_AUTH_ACCESS_TOKEN_FILE:-}" ]]; then
    extra_flags+=("--billing-project=${PROJECT_ID}")
  fi

  gcloud run deploy "${SERVICE_NAME}" \
    --project="${PROJECT_ID}" \
    --region="${REGION}" \
    --source="${APP_DIR}" \
    --set-env-vars="^|^NODE_ENV=production|GCP_PROJECT_ID=${PROJECT_ID}|ALLOWED_ORIGINS=${ALLOWED_ORIGINS}" \
    --set-secrets="JWT_SECRET=${JWT_SECRET_NAME}:latest" \
    --min-instances=0 \
    --max-instances=3 \
    --memory=512Mi \
    --cpu=1 \
    --concurrency=80 \
    --allow-unauthenticated \
    --quiet \
    "${extra_flags[@]}"
}

has_prod_firebase_api_key() {
  if [[ -n "${FIREBASE_API_KEY:-}" ]]; then
    return 0
  fi

  local prod_env="${ROOT_DIR}/env/.prod.env"
  if [[ ! -f "${prod_env}" ]]; then
    return 1
  fi

  local line val
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "${line}" || "${line}" == \#* ]] && continue
    if [[ "${line}" == FIREBASE_API_KEY=* ]]; then
      val="${line#FIREBASE_API_KEY=}"
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      if [[ ${#val} -ge 2 && ( ( "${val}" == \"*\" ) || ( "${val}" == \'*\' ) ) ]]; then
        val="${val:1:${#val}-2}"
      fi
      if [[ -n "${val}" ]]; then
        return 0
      fi
    fi
  done < "${prod_env}"

  return 1
}

deploy_hosting() {
  if ! has_prod_firebase_api_key; then
    echo "ERROR: FIREBASE_API_KEY is required to build and deploy Firebase Hosting." >&2
    echo "Set FIREBASE_API_KEY in the environment or add FIREBASE_API_KEY=<key> to ${ROOT_DIR}/env/.prod.env." >&2
    echo "Fetch the web API key with: npx -y firebase-tools@latest apps:sdkconfig WEB --project=${PROJECT_ID}" >&2
    exit 1
  fi

  echo "==> Building Angular production bundle..."
  (
    cd "${APP_DIR}"
    env -u NODE_ENV npm run build -- --configuration production
  )

  echo "==> Deploying Firebase Hosting to ${PROJECT_ID}..."
  (
    cd "${ROOT_DIR}"
    npx -y firebase-tools@latest deploy \
      --only hosting \
      --project="${PROJECT_ID}" \
      --non-interactive
  )
}

case "${1:-}" in
  "")
    deploy_rules
    deploy_api
    deploy_hosting
    ;;
  --api)
    deploy_api
    ;;
  --hosting)
    deploy_hosting
    ;;
  --rules)
    deploy_rules
    ;;
  --auth)
    deploy_auth
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    echo "ERROR: Unknown option: $1" >&2
    usage >&2
    exit 1
    ;;
esac

echo ""
echo "Deployment complete!"
echo "  Project:          ${PROJECT_ID} (${REGION})"
echo "  Firebase Hosting: https://${PROJECT_ID}.web.app"
echo "  Custom Domain:    https://guessnumber.sparkservos.org"
echo "  Cloud Run Logs:   gcloud run services logs read ${SERVICE_NAME} --project=${PROJECT_ID} --region=${REGION} --limit=50"

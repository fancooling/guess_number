#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
APP_DIR="${ROOT_DIR}/guess-number-app"

PROJECT_ID="${GCP_PROJECT_ID:-home-cloud-470623}"
export FIRESTORE_EMULATOR_HOST="${FIRESTORE_EMULATOR_HOST:-127.0.0.1:8085}"
export FIREBASE_AUTH_EMULATOR_HOST="${FIREBASE_AUTH_EMULATOR_HOST:-127.0.0.1:9099}"

if [[ ! -f "${ROOT_DIR}/env/.dev.env" ]]; then
  echo "ERROR: ${ROOT_DIR}/env/.dev.env not found." >&2
  echo "Create env/.dev.env with JWT_SECRET, ALLOWED_ORIGINS=http://localhost:4200, and PORT=3000." >&2
  exit 1
fi

detect_java_major() {
  if ! command -v java >/dev/null 2>&1; then
    echo "0"
    return
  fi
  local ver
  ver="$(java -version 2>&1 | awk -F '"' '/version/ {print $2; exit}')"
  if [[ -z "${ver}" ]]; then
    echo "0"
    return
  fi
  if [[ "${ver}" == 1.* ]]; then
    echo "${ver}" | cut -d. -f2
  else
    echo "${ver}" | cut -d. -f1
  fi
}

JAVA_MAJOR="$(detect_java_major)"
if [[ "${JAVA_MAJOR}" -ge 25 ]]; then
  if command -v firebase >/dev/null 2>&1; then
    FIREBASE_CMD=(firebase)
  else
    FIREBASE_CMD=(npx -y firebase-tools@latest)
  fi
elif [[ "${JAVA_MAJOR}" -ge 21 ]]; then
  echo "Detected Java ${JAVA_MAJOR} (< 25); using firebase-tools@15 for Firebase emulators."
  FIREBASE_CMD=(npx -y firebase-tools@15)
else
  echo "ERROR: Java 21+ is required to run Firebase Auth and Firestore emulators (found: ${JAVA_MAJOR})." >&2
  exit 1
fi

echo "Starting local development environment..."
echo "  Firebase Auth Emulator:      http://${FIREBASE_AUTH_EMULATOR_HOST}"
echo "  Cloud Firestore Emulator:    http://${FIRESTORE_EMULATOR_HOST}"
echo "  NestJS Backend (API):        http://localhost:3000/api"
echo "  Angular Dev Server (Proxy):  http://localhost:4200"
echo ""

cd "${ROOT_DIR}"
exec "${FIREBASE_CMD[@]}" emulators:exec \
  --only auth,firestore \
  --project "${PROJECT_ID}" \
  "cd \"${APP_DIR}\" && FIRESTORE_EMULATOR_HOST=\"${FIRESTORE_EMULATOR_HOST}\" FIREBASE_AUTH_EMULATOR_HOST=\"${FIREBASE_AUTH_EMULATOR_HOST}\" npm run start:dev"

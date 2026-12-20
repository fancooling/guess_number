# Guess Number Game

A multiplayer number guessing game built with an Angular + Capacitor frontend and a stateless NestJS backend running on Google Cloud Run, backed by Cloud Firestore, Firebase Authentication, and Firebase Hosting.

## Architecture

```
Browser / Capacitor App
  │
  ├── HTTPS (Web + API via Firebase Hosting CDN)
  │     ├── / & **          → Firebase Hosting static SPA (index.html fallback)
  │     │                     - `/` and `**/*.html`: Cache-Control: no-cache
  │     │                     - `**/*.@(js|css)`:    Cache-Control: public, max-age=31536000, immutable
  │     └── /api/**         → Cloud Run: guessnumber-api (us-west1, stateless NestJS)
  │                           - Verifies Firebase ID tokens via firebase-admin
  │                           - Issues & verifies backend JWTs (JWT_SECRET from Secret Manager)
  │                           - Performs ALL Firestore writes via @google-cloud/firestore
  │                           - Evaluates guesses against rooms/{roomId}/private/secret
  │
  ├── Firebase Auth (Google Sign-In)
  │     └── Web: signInWithPopup / Capacitor: GoogleAuth + signInWithCredential
  │         Exchanges Firebase ID token at POST /api/auth/google for a backend JWT
  │
  └── Cloud Firestore (us-west1, Native Mode, database: (default))
        ├── Direct client onSnapshot listeners (read-only, gated by firestore.rules)
        │     ├── Lobby:  rooms where status == 'waiting' (limit <= 50, signed-in users only)
        │     └── Active: rooms/{roomId} document subscription (signed-in users only)
        ├── Server-only collections (denied to all clients in firestore.rules)
        │     ├── players/{uid}               (profiles, stats, leaderboard data)
        │     └── rooms/{roomId}/private/*    (secret targetNumber for active games)
        └── Guests do not sign in to Firebase Auth and have zero client Firestore access
```

## Project Structure

```
guess_number/
├── firebase.json                        # Hosting rewrites/headers, Auth, Firestore, Emulators
├── .firebaserc                          # Default Firebase project (home-cloud-470623)
├── firestore.rules                      # Client read-only room rules; all writes server-only
├── firestore.indexes.json               # Composite index for leaderboard query
├── .github/workflows/
│   ├── deploy.yml                       # GitHub Actions CI/CD (test + selective GCP/Firebase deploy)
│   └── build-ios.yml                    # Manual macOS Capacitor iOS build
├── deploy/
│   └── deploy.sh                        # GCP + Firebase deploy script (--api, --hosting, --rules, --auth)
├── scripts/
│   ├── start_dev.sh                     # Local dev runner (Auth + Firestore emulators + NestJS + Angular)
│   ├── test.sh                          # Run Jest server & common unit tests
│   └── build_android.sh                 # Build Capacitor Android debug/release APK & AAB
├── env/                                 # Gitignored local environment files (.dev.env, .prod.env)
├── guess-number-app/
│   ├── src/
│   │   ├── app/                         # Angular 20 frontend
│   │   │   ├── components/              # leader-board, player-stats, room-list, room-lobby, room-game
│   │   │   ├── services/                # analytics, api, auth, game, room (REST + Firestore onSnapshot)
│   │   │   ├── firebase.config.ts       # Firebase Web SDK + local emulator connection
│   │   │   └── app.component.*          # Root component & single-player UI
│   │   ├── server/                      # NestJS 11 stateless backend (Cloud Run)
│   │   │   ├── auth/                    # Firebase Admin token verification, JWT guard & endpoints
│   │   │   ├── firestore/               # @google-cloud/firestore module & service
│   │   │   ├── game/                    # Target number generation & evaluation
│   │   │   ├── player/                  # Stats, profile, leaderboard, account deletion
│   │   │   ├── room/                    # Multiplayer REST controller (room.controller.ts) & service
│   │   │   ├── cors.config.ts           # Strict ALLOWED_ORIGINS parser & CORS options
│   │   │   ├── id-validation.ts         # Firestore document ID validation
│   │   │   ├── health.controller.ts     # GET /api/health
│   │   │   └── main.ts                  # NestJS bootstrap (/api prefix, CORS, port 8080)
│   │   └── common/                      # Shared TypeScript types & guess evaluator
│   ├── scripts/
│   │   └── generate-env.js              # Generates src/environments/environment(.prod).ts
│   ├── Dockerfile                       # Multi-stage Node 22 build for Cloud Run API
│   ├── capacitor.config.ts              # Android/iOS Capacitor config (hosted server.url)
│   ├── proxy.conf.json                  # Angular dev proxy (/api -> http://localhost:3000)
│   ├── package.json
│   └── tsconfig*.json
└── README.md
```

## GCP & Firebase Setup

The production stack runs on Google Cloud project `home-cloud-470623` in region `us-west1`.

### 1. Enable Required APIs

```bash
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  firestore.googleapis.com \
  secretmanager.googleapis.com \
  identitytoolkit.googleapis.com \
  firebase.googleapis.com \
  firebasehosting.googleapis.com \
  --project=home-cloud-470623
```

### 2. Provision Cloud Firestore (`(default)`, `us-west1`)

Create the `(default)` Firestore database in **Native Mode** in `us-west1`, then deploy security rules and composite indexes (`players`: `joinLeaderboard ASC, totalWins DESC`):

```bash
gcloud firestore databases create \
  --database="(default)" \
  --location=us-west1 \
  --type=firestore-native \
  --project=home-cloud-470623

./deploy/deploy.sh --rules
```

### 3. Configure Firebase Auth (Google Sign-In)

Google Sign-In branding, support email, and authorized redirect URIs are declared in `firebase.json` under `auth.providers.googleSignIn`. Deploy them with:

```bash
./deploy/deploy.sh --auth
# equivalent to: npx -y firebase-tools@latest deploy --only auth --project=home-cloud-470623 --non-interactive
```

### 4. Create `JWT_SECRET` in Secret Manager & Grant IAM Access

Generate a cryptographically random secret and store it in Secret Manager (never commit secrets to git):

```bash
openssl rand -base64 32 | tr -d '\n' | \
  gcloud secrets create guessnumber-jwt-secret \
    --data-file=- \
    --replication-policy=automatic \
    --project=home-cloud-470623
```

Grant the Cloud Run runtime service account access to Secret Manager and Cloud Firestore:

```bash
PROJECT_NUMBER=$(gcloud projects describe home-cloud-470623 --format='value(projectNumber)')
SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

gcloud secrets add-iam-policy-binding guessnumber-jwt-secret \
  --member="serviceAccount:${SA}" \
  --role="roles/secretmanager.secretAccessor" \
  --project=home-cloud-470623

gcloud projects add-iam-policy-binding home-cloud-470623 \
  --member="serviceAccount:${SA}" \
  --role="roles/datastore.user"
```

### 5. CORS (`ALLOWED_ORIGINS`)

The backend parses `ALLOWED_ORIGINS` as a comma-separated list of exact `http`/`https` origins (`src/server/cors.config.ts`). Wildcards (`*`) are ignored. Production defaults configured in `deploy/deploy.sh`:

```text
https://home-cloud-470623.web.app,https://home-cloud-470623.firebaseapp.com,https://guessnumber.sparkservos.org,https://guessnumber.flamebots.org
```

### 6. Custom Domain on Cloudflare (`guessnumber.sparkservos.org`)

1. In **Firebase Console → Hosting → Add custom domain**, add `guessnumber.sparkservos.org` to obtain the DNS verification and routing records.
2. In **Cloudflare DNS**, create:
   - A **DNS-only** (grey cloud, proxy **OFF**) `CNAME` record for `guessnumber` pointing to the Firebase Hosting target (`home-cloud-470623.web.app` / Firebase-provided target).
   - The `_acme-challenge` `TXT` record requested by Firebase Hosting so Google Trust Services can issue and auto-renew the managed TLS certificate.
3. Ensure `https://guessnumber.sparkservos.org/__/auth/handler` is listed in `firebase.json` (`auth.providers.googleSignIn.authorizedRedirectUris`) and `guessnumber.sparkservos.org` is in Firebase Auth Authorized Domains and `ALLOWED_ORIGINS`.

### 7. Firebase Web API Key (`env/.prod.env`) & GCP Key Restrictions

The Firebase Web API key is not hardcoded in source control. Before building or deploying Firebase Hosting, provide `FIREBASE_API_KEY` either in the environment or in the gitignored `env/.prod.env` file at the repository root:

```bash
# Fetch the Firebase Web SDK configuration (apiKey) for home-cloud-470623
npx -y firebase-tools@latest apps:sdkconfig WEB --project=home-cloud-470623

# Store in gitignored env/.prod.env
mkdir -p env
cat >> env/.prod.env <<'EOF'
FIREBASE_API_KEY=<apiKey-from-sdkconfig>
EOF
```

`deploy/deploy.sh --hosting` verifies that `FIREBASE_API_KEY` is non-empty (in the environment or `env/.prod.env`) before running the production Angular build. Local development uses the Firebase emulators and defaults to `demo-api-key` if `FIREBASE_API_KEY` is unset in `env/.dev.env`.

In Google Cloud (`APIs & Services → Credentials`), the browser API key is hardened with:
- **API restrictions** (strictly 3 APIs): Identity Toolkit API (`identitytoolkit.googleapis.com`), Token Service API (`securetoken.googleapis.com`), and Cloud Firestore API (`firestore.googleapis.com`).
- **HTTP referrer restrictions**: `https://home-cloud-470623.web.app/*`, `https://home-cloud-470623.firebaseapp.com/*`, `https://guessnumber.sparkservos.org/*`, `https://guessnumber.flamebots.org/*`, `http://localhost:4200/*`, and `http://127.0.0.1:4200/*`.

## Local Development

### Prerequisites

- **Node.js 22+** (matches the Cloud Run `node:22-alpine` image)
- **Java 21+** (required by the Firebase Auth & Firestore emulators; `scripts/start_dev.sh` automatically uses `firebase` on Java 25+ or falls back to `npx -y firebase-tools@15` on Java 21)

### Setup

1. Install dependencies:

   ```bash
   cd guess-number-app
   npm install
   ```

2. Create `env/.dev.env` at the repository root (the `env/` directory is gitignored):

   ```bash
   mkdir -p env
   cat > env/.dev.env <<'EOF'
   JWT_SECRET=<generate-with-openssl-rand-base64-32>
   ALLOWED_ORIGINS=http://localhost:4200
   PORT=3000
   EOF
   ```

### Run Local Dev Stack

From the repository root:

```bash
./scripts/start_dev.sh
```

This starts all local services together and shuts them down cleanly on `Ctrl+C`:
- **Firebase Auth Emulator**: `http://127.0.0.1:9099`
- **Cloud Firestore Emulator**: `http://127.0.0.1:8085` (loads `firestore.rules`)
- **NestJS API Server**: `http://localhost:3000/api` (`FIRESTORE_EMULATOR_HOST=127.0.0.1:8085`, `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`)
- **Angular Dev Server**: `http://localhost:4200` (proxies `/api` → `http://localhost:3000`)

### Run Tests & Builds

```bash
# Run Jest server & common unit tests (from repo root)
./scripts/test.sh

# Or from guess-number-app/
cd guess-number-app
npm run test:server
npm run build:server
env -u NODE_ENV npm run build -- --configuration production
```

## Production Deployment

Use `./deploy/deploy.sh` from the repository root:

```bash
# Full deploy: Firestore rules/indexes + Cloud Run API + Angular prod build + Firebase Hosting
./deploy/deploy.sh

# Targeted deploys
./deploy/deploy.sh --api       # Deploy Cloud Run service (guessnumber-api) only
./deploy/deploy.sh --hosting   # Build Angular prod bundle + deploy Firebase Hosting only
./deploy/deploy.sh --rules     # Deploy Firestore rules + indexes only
./deploy/deploy.sh --auth      # Deploy Firebase Auth config only
```

All defaults (`GCP_PROJECT_ID`, `GCP_REGION`, `CLOUD_RUN_SERVICE`, `JWT_SECRET_NAME`, `ALLOWED_ORIGINS`) can be overridden via environment variables. Run `./deploy/deploy.sh --help` for details.

### Cloud Run Configuration

- **Service**: `guessnumber-api` in `us-west1`
- **Scaling**: `--min-instances=0 --max-instances=3 --concurrency=80`
- **Resources**: `--memory=512Mi --cpu=1`
- **Secrets**: `JWT_SECRET=guessnumber-jwt-secret:latest`

### Inspect Logs & Verify Live Endpoints

```bash
# View recent Cloud Run logs
gcloud run services logs read guessnumber-api \
  --project=home-cloud-470623 \
  --region=us-west1 \
  --limit=50

# Verify health and public leaderboard endpoints through Firebase Hosting
curl -sS https://guessnumber.sparkservos.org/api/health
curl -sS https://guessnumber.sparkservos.org/api/players/leaderboard

# Verify Hosting Cache-Control headers
curl -sI https://guessnumber.sparkservos.org/ | grep -i cache-control
```

## CI/CD (GitHub Actions)

The repository includes an automated continuous deployment workflow in [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) (**Deploy to GCP & Firebase**):

- **Trigger & Selective Deploys**: Runs on every push to `main` (and manually via **Actions → Deploy to GCP & Firebase → Run workflow** with target `all`, `api`, `hosting`, or `rules`).
  1. Always runs Jest server/common unit tests and TypeScript checks for both the NestJS server and Angular app first.
  2. Inspects changed paths via `git diff` and deploys only affected targets (`firestore.rules`/`firestore.indexes.json`, Cloud Run `guessnumber-api`, and/or Firebase Hosting). Documentation-only pushes run tests and skip deployment.
  3. Runs serialized (`concurrency: deploy-production`, `cancel-in-progress: false`) and finishes with a live smoke check against `https://guessnumber.sparkservos.org/api/health` and `Cache-Control: no-cache` on `/`.
- **Keyless Authentication (Workload Identity Federation)**: Uses OIDC via `google-github-actions/auth@v2` with no static service account JSON keys:
  - **WIF Provider**: `projects/684202897324/locations/global/workloadIdentityPools/github-actions/providers/github`
  - **Attribute Condition**: Restricted strictly to `assertion.repository == 'fancooling/guess_number' && assertion.ref == 'refs/heads/main'`
  - **Deploy Service Account**: `github-deploy@home-cloud-470623.iam.gserviceaccount.com` (least-privilege IAM roles for Cloud Run, Cloud Build, Artifact Registry, Storage, Firebase Hosting, Firestore rules/indexes, and `iam.serviceAccountUser` on the Cloud Run runtime SA)
- **GitHub Configuration**:
  - **Secret `FIREBASE_API_KEY`**: Firebase Web API key used by `deploy/deploy.sh --hosting` during Angular production builds.
  - **Variable `ALLOWED_ORIGINS`**: Comma-separated CORS origins passed to `deploy/deploy.sh --api`.

To trigger a full manual deployment from the CLI:

```bash
gh workflow run deploy.yml --ref main -f target=all
```

## Mobile (Capacitor Android / iOS)

The mobile apps use Capacitor's hosted `server.url` mode configured in `guess-number-app/capacitor.config.ts`, loading the live HTTPS web application directly while bridging native Google Sign-In via `@codetrix-studio/capacitor-google-auth` (`serverClientId` configured in `capacitor.config.ts`).

### Build Android

```bash
# Debug APK
./scripts/build_android.sh

# Release AAB + APK (prompts for KEYSTORE_PASSWORD if unset)
./scripts/build_android.sh --production
```

### Sync iOS

```bash
cd guess-number-app
env -u NODE_ENV npm run build -- --configuration production
npx cap sync ios
```

## API Reference

All endpoints are served under `/api` (rewritten by Firebase Hosting to Cloud Run `guessnumber-api`). Protected endpoints require `Authorization: Bearer <jwt>`.

### Health & Authentication

| Method | Path | Auth | Request Body | Description |
|--------|------|------|--------------|-------------|
| `GET` | `/api/health` | Public | — | Health check (`{ status: 'ok', timestamp }`) |
| `POST` | `/api/auth/google` | Public | `{ idToken }` | Verify Firebase Google ID token via `firebase-admin`, upsert player, return backend JWT |
| `POST` | `/api/auth/guest` | Public | — | Issue a guest JWT (single-player only; no profile or multiplayer room access) |

### Players

| Method | Path | Auth | Request Body | Description |
|--------|------|------|--------------|-------------|
| `GET` | `/api/players/leaderboard` | Public | — | Top 100 players with `joinLeaderboard == true`, ordered by `totalWins` desc |
| `GET` | `/api/players/:uid` | Public | — | Fetch a player's public stats by UID |
| `GET` | `/api/players/profile` | JWT (non-guest) | — | Get authenticated player's `displayName` and `joinLeaderboard` flag |
| `POST` | `/api/players/profile` | JWT (non-guest) | `{ displayName, joinLeaderboard }` | Update display name (1–20 chars) and leaderboard opt-in |
| `DELETE` | `/api/players/account` | JWT (non-guest) | — | Delete player account and associated stats |
| `POST` | `/api/players/game-result` | JWT (non-guest) | `{ length, guessCount }` | Record a completed solo game win |

### Multiplayer Rooms

All room mutations require a non-guest JWT and run inside atomic Firestore transactions on Cloud Run.

| Method | Path | Auth | Request Body | Description |
|--------|------|------|--------------|-------------|
| `POST` | `/api/rooms` | JWT (non-guest) | `{ name }` | Create a new multiplayer room (sets caller as creator and player 1) |
| `POST` | `/api/rooms/:id/join` | JWT (non-guest) | — | Join a waiting room (up to 3 players) |
| `POST` | `/api/rooms/:id/leave` | JWT (non-guest) | — | Leave a room (creator leaving deletes the room; non-creator leaving removes only that player) |
| `POST` | `/api/rooms/:id/start` | JWT (non-guest) | `{ length }` | Start the game (room creator only; writes secret target to `rooms/:id/private/secret`) |
| `POST` | `/api/rooms/:id/guess` | JWT (non-guest) | `{ guess }` | Submit a guess on your turn; evaluates green/yellow lights and advances turn or ends game |
| `POST` | `/api/rooms/:id/restart` | JWT (non-guest) | `{ length }` | Start a new round in a finished room (room creator only) |
| `POST` | `/api/rooms/:id/timeout` | JWT (non-guest) | — | Advance turn when the 60-second turn deadline (`turnExpiresAt`) has passed |
| `POST` | `/api/rooms/:id/heartbeat` | JWT (non-guest) | — | Refresh player `lastSeen` timestamp (sent every 30s; prunes players inactive > 120s) |

### Real-Time Sync (Firestore `onSnapshot`)

Instead of maintaining stateful server connections, real-time room updates are pushed directly from Cloud Firestore to authenticated clients:

- **Room Lobby**: `RoomService` subscribes with `onSnapshot` to `query(collection(db, 'rooms'), where('status', '==', 'waiting'), limit(50))`, matching the `allow list` rule in `firestore.rules`.
- **Active Room**: Once in a room, `RoomService` subscribes with `onSnapshot` to `doc(db, 'rooms', roomId)` across `waiting`, `playing`, and `finished` states (`allow get`).
- **Turn Timer & Presence**: Clients compute the 60-second countdown locally from `gameState.turnExpiresAt` and call `POST /api/rooms/:id/timeout` on expiry; `POST /api/rooms/:id/heartbeat` runs every 30 seconds to keep presence fresh.
- **Security Isolation**: All client writes are denied in `firestore.rules`. The secret `targetNumber` lives exclusively in `rooms/{roomId}/private/secret` (denied to all clients) so guesses can only be evaluated server-side.

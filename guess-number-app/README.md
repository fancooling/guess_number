# Guess Number App (`guess-number-app`)

Angular 20 + Capacitor frontend and stateless NestJS 11 backend for the Guess Number multiplayer game.

For full system architecture, GCP & Firebase setup, production deployment (`../deploy/deploy.sh`), custom domain configuration, and the complete REST API + Firestore `onSnapshot` specification, see the root [../README.md](../README.md).

## Source Layout

```
src/
├── app/                              # Angular frontend
│   ├── components/
│   │   ├── leader-board/             # Top-100 leaderboard modal
│   │   ├── player-stats/             # Per-length player stats modal
│   │   ├── room-list/                # Multiplayer lobby (create/join rooms)
│   │   ├── room-lobby/               # Waiting room before round starts
│   │   └── room-game/                # Active multiplayer turn-based game view
│   ├── services/
│   │   ├── analytics.service.ts      # Client analytics wrapper
│   │   ├── api.service.ts            # REST calls for player stats, profile, leaderboard
│   │   ├── auth.service.ts           # Firebase Auth Google Sign-In + backend JWT & guest auth
│   │   ├── game.service.ts           # Single-player game state
│   │   └── room.service.ts           # Room REST mutations + Firestore onSnapshot listeners
│   ├── firebase.config.ts            # Firebase Web SDK init & local emulator wiring
│   ├── app.component.*               # Root layout & single-player mode
│   └── app.config.ts                 # Angular application providers
├── server/                           # Stateless NestJS backend (deployed to Cloud Run)
│   ├── auth/                         # Firebase Admin ID token verification, JWT guard & routes
│   ├── firestore/                    # @google-cloud/firestore client module & service
│   ├── game/                         # Secret number generation & evaluation
│   ├── player/                       # Player stats, profile, leaderboard, account deletion
│   ├── room/                         # Multiplayer REST controller & transactional room service
│   ├── cors.config.ts                # Strict ALLOWED_ORIGINS CORS configuration
│   ├── id-validation.ts              # Document ID input validation
│   ├── health.controller.ts          # GET /api/health
│   └── main.ts                       # Bootstrap (/api global prefix, CORS, port 8080)
└── common/                           # Shared frontend/backend code
    ├── types/                        # Auth, Player, and Room TypeScript interfaces
    └── utils/                        # Guess evaluation helper & unit tests
```

## Local Commands

> **Tip**: Run `../scripts/start_dev.sh` from the repository root to start the Firebase Auth (`127.0.0.1:9099`) and Cloud Firestore (`127.0.0.1:8085`) emulators automatically alongside NestJS and Angular.

From `guess-number-app/`:

```bash
# Install dependencies
npm install

# Run Angular dev server (localhost:4200, proxies /api -> localhost:3000) + NestJS watch server
# (Requires Firebase Auth + Firestore emulators running, or use ../scripts/start_dev.sh)
npm run start:dev

# Run Jest unit tests for server & shared common code
npm run test:server

# Build Angular frontend (generates environments and runs Jest via prebuild)
env -u NODE_ENV npm run build -- --configuration production

# Build NestJS backend to dist/server/
npm run build:server
```

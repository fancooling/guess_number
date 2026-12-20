const fs = require('fs');
const path = require('path');

function parseEnvFile(filePath) {
  const result = {};
  if (!fs.existsSync(filePath)) return result;
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

function buildEnvironment(isProduction, fileVars) {
  const get = (key, fallback = '') => {
    if (process.env[key] !== undefined) return process.env[key];
    if (fileVars[key] !== undefined) return fileVars[key];
    return fallback;
  };

  return {
    production: isProduction,
    googleClientId: get(
      'FIREBASE_GOOGLE_CLIENT_ID',
      '684202897324-db9gb6rpbhabmegjf9l96l70rq5cf7h5.apps.googleusercontent.com',
    ),
    useFirestoreEmulator: !isProduction,
    firestoreEmulatorHost: get('FIRESTORE_EMULATOR_HOST', '127.0.0.1:8085'),
    authEmulatorUrl: get('FIREBASE_AUTH_EMULATOR_URL', 'http://127.0.0.1:9099'),
    firebase: {
      apiKey: get('FIREBASE_API_KEY', isProduction ? '' : 'demo-api-key'),
      authDomain: get('FIREBASE_AUTH_DOMAIN', 'home-cloud-470623.firebaseapp.com'),
      projectId: get('FIREBASE_PROJECT_ID', 'home-cloud-470623'),
      storageBucket: get('FIREBASE_STORAGE_BUCKET', 'home-cloud-470623.firebasestorage.app'),
      messagingSenderId: get('FIREBASE_MESSAGING_SENDER_ID', '684202897324'),
      appId: get('FIREBASE_APP_ID', '1:684202897324:web:c7615f0df2f68975a81409'),
    },
  };
}

const envDir = path.join(__dirname, '..', '..', 'env');
const devVars = parseEnvFile(path.join(envDir, '.dev.env'));
const prodVars = parseEnvFile(path.join(envDir, '.prod.env'));

const devEnv = buildEnvironment(false, devVars);
const prodEnv = buildEnvironment(true, prodVars);

const outDir = path.join(__dirname, '..', 'src', 'environments');
fs.mkdirSync(outDir, { recursive: true });

fs.writeFileSync(
  path.join(outDir, 'environment.ts'),
  `export const environment = ${JSON.stringify(devEnv, null, 2)};\n`,
);
fs.writeFileSync(
  path.join(outDir, 'environment.prod.ts'),
  `export const environment = ${JSON.stringify(prodEnv, null, 2)};\n`,
);

console.log(
  `Generated environment.ts (production=false, useFirestoreEmulator=true) and environment.prod.ts (production=true, useFirestoreEmulator=false, projectId=${prodEnv.firebase.projectId})`,
);

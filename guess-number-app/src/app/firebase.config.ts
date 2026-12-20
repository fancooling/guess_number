import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore';
import { environment } from '../environments/environment';

export const firebaseConfig = {
  apiKey: environment.firebase.apiKey,
  authDomain: environment.firebase.authDomain,
  projectId: environment.firebase.projectId,
  storageBucket: environment.firebase.storageBucket,
  messagingSenderId: environment.firebase.messagingSenderId,
  appId: environment.firebase.appId,
};

export const app = initializeApp(firebaseConfig);
export const firebaseAuth = getAuth(app);
export const db = getFirestore(app);

if (environment.useFirestoreEmulator) {
  const [host, portStr] = environment.firestoreEmulatorHost.split(':');
  const port = Number(portStr) || 8085;
  connectFirestoreEmulator(db, host || '127.0.0.1', port);
  connectAuthEmulator(firebaseAuth, environment.authEmulatorUrl, {
    disableWarnings: true,
  });
}

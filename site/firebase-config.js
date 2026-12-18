// Your Firebase project's web app config, from Firebase console → Project settings →
// Your apps. These values are public: they only say which project to talk to. Who may
// read or write is decided by the database rules in firestore.rules.

export const FIREBASE_VERSION = '13.5.1'; // keep in step with SDK_VERSION in sw.js
export const SYNC_ENABLED = true; // false turns sync off on every device (Settings says so)

export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyD2jrw0_ztsULxigWJgix6IePfmhyqkeCY',
  authDomain: 'my-tube-personal.firebaseapp.com',
  projectId: 'my-tube-personal',
  appId: '1:433447490317:web:21b4d1bc6ab633fb0c1644',
};

// For local testing against the Firebase emulators: http://localhost:8000/?emulator=1
export const EMULATOR_CONFIG = {
  apiKey: 'demo-api-key',
  authDomain: 'demo-mytube.firebaseapp.com',
  projectId: 'demo-mytube',
  appId: '1:000000000000:web:0000000000000000',
};

export function useEmulator() {
  return ['localhost', '127.0.0.1'].includes(location.hostname) &&
    new URLSearchParams(location.search).get('emulator') === '1';
}

export function syncConfigured() {
  return SYNC_ENABLED && (useEmulator() || Boolean(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId));
}

import {getApp, getApps, initializeApp} from "firebase/app";
import {initializeAppCheck, ReCaptchaEnterpriseProvider} from "firebase/app-check";
import {connectAuthEmulator, getAuth, GoogleAuthProvider} from "firebase/auth";
import {connectFirestoreEmulator, getFirestore} from "firebase/firestore";
import {connectFunctionsEmulator, getFunctions} from "firebase/functions";

const config = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const firebaseConfigured = Object.values(config).every(Boolean);
const appCheckRequired = import.meta.env.VITE_ENFORCE_APP_CHECK === "true";
const appCheckSiteKey = import.meta.env.VITE_FIREBASE_APPCHECK_SITE_KEY;
export const firebaseConfigurationComplete = firebaseConfigured && (!appCheckRequired || Boolean(appCheckSiteKey));
export const firebaseApp = firebaseConfigurationComplete ? (getApps().length ? getApp() : initializeApp(config)) : null;
export const firebaseAuth = firebaseApp ? getAuth(firebaseApp) : null;
export const firebaseDb = firebaseApp ? getFirestore(firebaseApp) : null;
export const firebaseFunctions = firebaseApp ? getFunctions(firebaseApp, "us-central1") : null;
export const googleProvider = new GoogleAuthProvider();

if (firebaseApp && import.meta.env.VITE_USE_FIREBASE_EMULATORS === "true" && import.meta.env.VITE_FIREBASE_APPCHECK_DEBUG_TOKEN === "true") {
  (self as typeof self & {FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean}).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
}

export const firebaseAppCheck = firebaseApp && appCheckRequired && import.meta.env.VITE_USE_FIREBASE_EMULATORS !== "true" && appCheckSiteKey ?
  initializeAppCheck(firebaseApp, {provider: new ReCaptchaEnterpriseProvider(appCheckSiteKey), isTokenAutoRefreshEnabled: true}) : null;

if (firebaseApp && import.meta.env.VITE_USE_FIREBASE_EMULATORS === "true") {
  if (firebaseAuth) {
    try { connectAuthEmulator(firebaseAuth, "http://127.0.0.1:9099", {disableWarnings: true}); } catch { /* already connected during hot reload */ }
  }
  if (firebaseDb) {
    try { connectFirestoreEmulator(firebaseDb, "127.0.0.1", 8080); } catch { /* already connected during hot reload */ }
  }
  if (firebaseFunctions) {
    try { connectFunctionsEmulator(firebaseFunctions, "127.0.0.1", 5001); } catch { /* already connected during hot reload */ }
  }
}

export const publicAppOrigin = import.meta.env.VITE_PUBLIC_APP_ORIGIN || window.location.origin;

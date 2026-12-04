import admin from "firebase-admin";
import {env} from "./env";
import {readFileSync} from "fs";
import {logger} from "@/utils/logger";

/**
 * Firebase Admin yalnızca eski (Firebase telefon girişiyle kayıtlı) kullanıcıların
 * cihazlarında kalan oturumu bir kereliğine JWT'ye çevirmek için kullanılır.
 * Kimlik doğrulamanın geri kalanı JWT ile yapılır (bkz. utils/jwt.ts).
 */
let firebaseApp: admin.app.App | null = null;

export function isFirebaseConfigured(): boolean {
  return !!env.FIREBASE_SERVICE_ACCOUNT_PATH;
}

export function initializeFirebase() {
  if (firebaseApp) {
    return firebaseApp;
  }

  if (!env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    logger.warn("FIREBASE_SERVICE_ACCOUNT_PATH not set: legacy Firebase session exchange is disabled");
    return null;
  }

  const serviceAccount = JSON.parse(readFileSync(env.FIREBASE_SERVICE_ACCOUNT_PATH, "utf-8"));

  firebaseApp = admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });

  logger.info("✅ Firebase Admin SDK initialized (legacy session exchange)");
  return firebaseApp;
}

export async function verifyFirebaseToken(token: string) {
  const app = firebaseApp || initializeFirebase();
  if (!app) {
    throw new Error("Legacy Firebase exchange is not configured");
  }

  try {
    return await app.auth().verifyIdToken(token);
  } catch (error) {
    logger.error("❌ Firebase token verification failed", error);
    throw new Error("Invalid authentication token");
  }
}

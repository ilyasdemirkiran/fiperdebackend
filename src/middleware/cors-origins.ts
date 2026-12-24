import { cors } from "hono/cors";
import { logger } from "@/utils/logger";

/**
 * CORS izin listesi. Kimlik doğrulama Bearer başlığıyla (çerez yok) olduğu için `*` doğrudan açık
 * değildi; yine de API'yi yalnızca kendi istemcilerimiz tarayıcıdan çağırabilsin.
 * Origin göndermeyen istekler (PayTR bildirimi, sunucu-sunucu, curl) CORS'tan etkilenmez.
 * Ek origin gerekirse: `.env` → `CORS_ORIGINS=https://a.example,https://b.example`
 */
const STATIC_ORIGINS = new Set([
  // Web (Netlify): prod alan adı + site adresleri
  "https://fisoft.app",
  "https://www.fisoft.app",
  "https://fiperde.netlify.app",
  "https://fiperdetest.netlify.app",
  // Tanıtım sitesi: hesap silme sayfası (/delete-account) giriş yapıp hesabı tarayıcıdan siler
  "https://fisoft.tech",
  "https://perde.fisoft.tech",
  // Capacitor: iOS `capacitor://localhost`, Android `https://localhost` (eski sürümler http)
  "capacitor://localhost",
  "ionic://localhost",
  "https://localhost",
  "http://localhost",
]);

const PATTERNS = [
  // Netlify deploy önizlemeleri: https://<id>--fiperde.netlify.app
  /^https:\/\/[a-z0-9-]+--(fiperde|fiperdetest)\.netlify\.app$/,
  // Yerel geliştirme (Vite): her port
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/,
];

const extraOrigins = () =>
  new Set(
    (process.env.CORS_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );

export function isAllowedOrigin(origin: string, extra: Set<string> = extraOrigins()): boolean {
  return STATIC_ORIGINS.has(origin) || extra.has(origin) || PATTERNS.some((p) => p.test(origin));
}

// Reddedilen origin'leri bir kez logla: yeni bir istemci adresi unutulduysa loglarda görünür
const reported = new Set<string>();

export const corsMiddleware = () => {
  const extra = extraOrigins();
  return cors({
    origin: (origin) => {
      if (!origin) return null;
      if (isAllowedOrigin(origin, extra)) return origin;
      if (reported.size < 100 && !reported.has(origin)) {
        reported.add(origin);
        logger.warn("CORS origin rejected", { origin });
      }
      return null;
    },
  });
};

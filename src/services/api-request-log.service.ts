import { getApiRequestLogsCollection } from "@/repositories/collections/customer.collections";
import type { FIUser } from "@/types/user/fi_user";
import { logger } from "@/utils/logger";
import { Timestamp } from "firebase-admin/firestore";
import { format } from "date-fns";

/** Kayıtlar bu kadar gün sonra Mongo TTL indeksiyle silinir. */
export const API_REQUEST_LOG_RETENTION_DAYS = 30;

/**
 * Kaydedilmeyen yollar: sık ve anlamsız (presence heartbeat'i 35 sn'de bir, sürüm kontrolü)
 * ya da firmanın kendi işi olmayan (sudo yönetim paneli, ödeme geri çağrısı).
 */
const EXCLUDED_PREFIXES = [
  "/api/presence",
  "/api/update",
  "/api/management",
  "/api/payTRPublic",
  "/api/public",
];

export function shouldLogApiRequest(method: string, path: string): boolean {
  if (method === "OPTIONS" || method === "HEAD") return false;
  if (!path.startsWith("/api/")) return false;
  return !EXCLUDED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** İstemcinin `X-Client-Platform` başlığı; bilinmeyen değer kaydedilmez. */
export function parseClientPlatform(value: string | undefined): "web" | "ios" | "android" | undefined {
  return value === "web" || value === "ios" || value === "android" ? value : undefined;
}

export class ApiRequestLogService {
  /** Yanıtı bekletmemek için çağıran beklemez; hata yalnızca loglanır. */
  async record(data: {
    user: FIUser;
    method: string;
    path: string;
    statusCode: number;
    durationMs: number;
    platform?: "web" | "ios" | "android";
  }): Promise<void> {
    const companyId = data.user.companyId;
    if (!companyId) return;

    try {
      const now = new Date();
      await getApiRequestLogsCollection(companyId).insertOne({
        userId: data.user._id,
        userName: `${data.user.name} ${data.user.surname}`.trim(),
        userRole: data.user.role,
        method: data.method,
        path: data.path,
        statusCode: data.statusCode,
        durationMs: data.durationMs,
        ...(data.platform ? { platform: data.platform } : {}),
        date: format(now, "yyyy-MM-dd"),
        createdAt: Timestamp.fromDate(now),
        expireAt: new Date(now.getTime() + API_REQUEST_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000),
      });
    } catch (error) {
      logger.error("Failed to record API request", error, {
        companyId,
        method: data.method,
        path: data.path,
      });
    }
  }
}

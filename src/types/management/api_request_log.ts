import { z } from "zod";
import { timestampSchema } from "@/types/timestamp";

/** Firma kullanıcısının backend'e attığı tek bir API isteği (firma veritabanında `api_request_logs`). */
export const apiRequestLogSchema = z.object({
  _id: z.any().optional(),
  userId: z.string(),
  userName: z.string(),
  userRole: z.string().optional(),
  method: z.string(),
  path: z.string(),
  statusCode: z.number(),
  durationMs: z.number(),
  platform: z.enum(["web", "ios", "android"]).optional(),
  date: z.string(), // YYYY-MM-DD
  createdAt: timestampSchema,
  /** TTL indeksi bu tarihte kaydı siler (Mongo TTL yalnızca BSON Date ile çalışır). */
  expireAt: z.date(),
});

export type ApiRequestLogDb = z.infer<typeof apiRequestLogSchema>;

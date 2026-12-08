import { createMiddleware } from "hono/factory";
import type { Env } from "@/types/hono";
import {
  ApiRequestLogService,
  parseClientPlatform,
  shouldLogApiRequest,
} from "@/services/api-request-log.service";

const apiRequestLogService = new ApiRequestLogService();

/**
 * Firma kullanıcısının her API isteğini firma veritabanına yazar (yönetim panelinde
 * firma detayı → "API İstekleri"). Kullanıcıyı route'taki authMiddleware set eder;
 * bu yüzden kayıt `next()`'ten sonra yapılır. Girişsiz istekler kaydedilmez.
 */
export const apiRequestLogger = createMiddleware<Env>(async (c, next) => {
  const startTime = performance.now();
  await next();

  const method = c.req.method;
  const path = c.req.path;
  if (!shouldLogApiRequest(method, path)) return;

  const user = c.get("user");
  if (!user?.companyId) return;

  void apiRequestLogService.record({
    user,
    method,
    path,
    statusCode: c.res.status,
    durationMs: Math.round(performance.now() - startTime),
    platform: parseClientPlatform(c.req.header("X-Client-Platform")),
  });
});

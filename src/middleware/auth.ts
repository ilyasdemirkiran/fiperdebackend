import {createMiddleware} from "hono/factory";
import {verifyAuthToken} from "@/utils/jwt";
import {logger, setLogContext} from "@/utils/logger";
import {type Env} from "@/types/hono";
import {UserRepository} from "@/repositories/user.repository";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";

const unauthorized = (message: string) => ({
  success: false,
  error: {message, code: "AUTH_ERROR"},
});

export const authMiddleware = createMiddleware<Env>(async (c, next) => {
  const authHeader = c.req.header("Authorization");

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return c.json(unauthorized("Missing or invalid Authorization header"), 401);
  }

  let userId: string;
  let tokenVersion: number;
  try {
    ({sub: userId, tv: tokenVersion} = await verifyAuthToken(authHeader.substring(7)));
  } catch (error) {
    // Mesaj token'ın kendisini içerir (hono/jwt); loga yalnızca hata türü yazılır
    logger.warn("JWT verification failed", {error: (error as Error)?.name});
    return c.json(unauthorized("Invalid or expired token"), 401);
  }

  const [user, credentials] = await Promise.all([
    new UserRepository().findById(userId),
    new UserCredentialsRepository().findById(userId),
  ]);

  if (!user) {
    return c.json(unauthorized("User not found in database"), 401);
  }

  // Şifre değişince tokenVersion artar → eski token'lar geçersiz
  if ((credentials?.tokenVersion ?? 0) !== tokenVersion) {
    return c.json(unauthorized("Session expired"), 401);
  }

  c.set("user", user);
  setLogContext("companyId", user.companyId);
  setLogContext("userId", user._id);

  await next();
});

/**
 * Firma kapsamlı uçlar için (authMiddleware'den sonra). Firmadan çıkarılan / firması olmayan kullanıcının
 * token'ı hâlâ geçerlidir; bu kontrol olmazsa `user.companyId!` undefined olur ve tüm firmasız kullanıcılar
 * ortak "fi_undefined" veritabanını paylaşırdı.
 */
export const requireCompany = createMiddleware<Env>(async (c, next) => {
  const user = c.get("user");
  if (!user?.companyId) {
    return c.json(
      {success: false, error: {message: "User does not belong to a company", code: 403, reason: "COMPANY_REQUIRED"}},
      403,
    );
  }
  await next();
});

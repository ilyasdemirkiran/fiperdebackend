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
    logger.warn("JWT verification failed", {error: (error as Error)?.message});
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

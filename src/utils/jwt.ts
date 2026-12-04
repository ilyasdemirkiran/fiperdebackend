import {sign, verify} from "hono/jwt";
import {env} from "@/config/env";

export type AuthTokenPayload = {
  /** user _id */
  sub: string;
  /** user_credentials.tokenVersion: şifre değişince artar, eski token'lar geçersiz olur */
  tv: number;
  iat: number;
  exp: number;
};

const ALG = "HS256";

export async function signAuthToken(userId: string, tokenVersion: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: AuthTokenPayload = {
    sub: userId,
    tv: tokenVersion,
    iat: now,
    exp: now + env.JWT_EXPIRES_IN_DAYS * 24 * 60 * 60,
  };
  return sign(payload, env.JWT_SECRET, ALG);
}

export async function verifyAuthToken(token: string): Promise<AuthTokenPayload> {
  const payload = (await verify(token, env.JWT_SECRET, ALG)) as Partial<AuthTokenPayload>;
  if (typeof payload.sub !== "string" || typeof payload.tv !== "number") {
    throw new Error("Invalid authentication token");
  }
  return payload as AuthTokenPayload;
}

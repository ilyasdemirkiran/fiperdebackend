import {sign, verify} from "hono/jwt";
import {env} from "@/config/env";

/**
 * Tedarikçi dosyası için süreli, imzalı herkese açık bağlantı belirteci.
 * Office belgeleri tarayıcıda Microsoft'un çevrimiçi görüntüleyicisiyle açılır; görüntüleyici dosyayı kendi
 * sunucusundan oturumsuz çeker. Belirteç dosyayı ve firmasını taşır: yalnızca o firmanın o dosyası, kısa süre
 * boyunca açılabilir (eskiden kimlik bilen herkes tüm firmalarda arama yaptırabiliyordu).
 * `sub`/`tv` taşımadığı için oturum belirteci olarak kabul edilmez (verifyAuthToken reddeder).
 */
export const ATTACHMENT_LINK_TTL_SECONDS = 60 * 60;

const ALG = "HS256";
const TYPE = "vendor-attachment";

export type AttachmentLinkPayload = {
  typ: typeof TYPE;
  /** attachment _id */
  aid: string;
  /** companyId */
  cid: string;
  exp: number;
};

export async function signAttachmentLink(
  attachmentId: string,
  companyId: string,
  ttlSeconds = ATTACHMENT_LINK_TTL_SECONDS,
): Promise<{ token: string; expiresAt: Date }> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload: AttachmentLinkPayload = {typ: TYPE, aid: attachmentId, cid: companyId, exp};
  return {token: await sign(payload, env.JWT_SECRET, ALG), expiresAt: new Date(exp * 1000)};
}

/** Geçersiz, süresi dolmuş ya da başka türde belirteçte null döner */
export async function verifyAttachmentLink(token: string): Promise<AttachmentLinkPayload | null> {
  try {
    const payload = (await verify(token, env.JWT_SECRET, ALG)) as Partial<AttachmentLinkPayload>;
    if (payload.typ !== TYPE || typeof payload.aid !== "string" || typeof payload.cid !== "string") {
      return null;
    }
    return payload as AttachmentLinkPayload;
  } catch {
    return null;
  }
}

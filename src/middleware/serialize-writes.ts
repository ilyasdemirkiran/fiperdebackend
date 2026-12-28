import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "@/types/hono";

/** Anahtar başına sıranın son işi; sıra boşalınca kayıt silinir */
const tails = new Map<string, Promise<void>>();

/** Aynı anahtarla gelen işleri geliş sırasıyla, birer birer çalıştırır. Farklı anahtarlar birbirini beklemez. */
export async function runExclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => (release = resolve));
  tails.set(key, current);

  await previous;
  try {
    return await work();
  } finally {
    release();
    if (tails.get(key) === current) tails.delete(key);
  }
}

/** Testler için: bekleyen ya da çalışan işi olan anahtar sayısı */
export const pendingKeyCount = () => tails.size;

const serializeBy = (keyOf: (c: Context<Env>) => string | undefined) =>
  createMiddleware<Env>(async (c, next) => {
    const key = c.req.method === "GET" ? undefined : keyOf(c);
    if (!key) return next();

    // Gövde sıraya girmeden okunur (Hono saklar): yavaş bağlantı diğer istekleri bekletmesin
    await c.req.text();
    await runExclusive(key, next);
  });

/**
 * Aynı kayda yazan istekleri sıraya koyar. Teklif ve satış işlemleri kaydı okuyup değiştirip bütün olarak geri
 * yazar; aynı anda gelen iki istek aynı eski hâli okursa sonuncusu diğerinin kalemini/tahsilatını siler.
 * Sıra bellekte tutulur: backend tek süreç çalıştığı sürece yeterlidir. Birden fazla kopya çalıştırılacaksa
 * veritabanı düzeyinde (sürüm alanı ya da transaction) kilit gerekir.
 */
export const serializeWrites = (scope: string, param: string) =>
  serializeBy((c) => {
    const id = c.req.param(param as never) as string | undefined;
    return id && `${scope}:${c.get("user").companyId}:${id}`;
  });

/**
 * Firmanın bu alandaki bütün yazmalarını sıraya koyar. Takvim için: görev taşımak iki günün kaydını birden
 * değiştirir ve görev kimliğiyle gelen istekte günün hangisi olduğu baştan belli değildir.
 */
export const serializeCompanyWrites = (scope: string) =>
  serializeBy((c) => `${scope}:${c.get("user").companyId}`);

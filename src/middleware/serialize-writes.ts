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

/**
 * Aynı kayda yazan istekleri sıraya koyar. Teklif ve satış işlemleri kaydı okuyup değiştirip bütün olarak geri
 * yazar; aynı anda gelen iki istek aynı eski hâli okursa sonuncusu diğerinin kalemini/tahsilatını siler.
 * Sıra bellekte tutulur: backend tek süreç çalıştığı sürece yeterlidir. Birden fazla kopya çalıştırılacaksa
 * veritabanı düzeyinde (sürüm alanı ya da transaction) kilit gerekir.
 */
export const serializeWrites = (scope: string, param: string) =>
  createMiddleware<Env>(async (c, next) => {
    const id = c.req.param(param as never) as string | undefined;
    if (c.req.method === "GET" || !id) return next();

    // Gövde sıraya girmeden okunur (Hono saklar): yavaş bağlantı diğer istekleri bekletmesin
    await c.req.text();
    await runExclusive(`${scope}:${c.get("user").companyId}:${id}`, next);
  });

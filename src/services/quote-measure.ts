import type { QuoteItemMeasure } from "@/types/quotes/quote";

/**
 * Ölçülü satırın fiyatla çarpılacak miktarı (m² veya metre). Yuvarlama yapılmaz;
 * toPrecision yalnızca kayan nokta artığını (6.467174999999999) temizler.
 * İstemcideki karşılığı: fisolid `lib/utils/quoteMeasure.ts`.
 */
export function measureQuantity(m: QuoteItemMeasure): number {
  const raw = m.unit === "m2" ? (m.width * m.height * m.count) / 10_000 : ((m.width * m.pleat + (m.seam ?? 0)) * m.count) / 100;
  return Number(raw.toPrecision(12));
}

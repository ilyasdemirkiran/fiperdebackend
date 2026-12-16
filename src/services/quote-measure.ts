import type { QuoteItemMeasure, QuoteItemMinSize } from "@/types/quotes/quote";

/**
 * Ölçülü satırın fiyatla çarpılacak miktarı (m² veya metre). Yuvarlama yapılmaz;
 * toPrecision yalnızca kayan nokta artığını (6.467174999999999) temizler.
 * `minSize` m²'de önce kısa kalan kenarı tamamlar (en az 100 × 200 iken 80 × 260 → 100 × 260), sonra perde başına
 * alanı (en az 1 m² iken 50 × 60 → 1 m², 50 × 300 → 1,5 m²).
 * İstemcideki karşılığı: fisolid `lib/utils/quoteMeasure.ts`.
 */
export function measureQuantity(m: QuoteItemMeasure, minSize?: QuoteItemMinSize): number {
  const raw =
    m.unit === "m2"
      ? Math.max((Math.max(m.width, minSize?.width ?? 0) * Math.max(m.height, minSize?.height ?? 0)) / 10_000, minSize?.area ?? 0) * m.count
      : ((m.width * m.pleat + (m.seam ?? 0)) * m.count) / 100;
  return Number(raw.toPrecision(12));
}

import type { QuoteRoom } from "@/types/quotes/quote";

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface QuoteSummary {
  /** Satır indirimleri düşülmüş, KDV hariç ara toplam */
  total: number;
  /** Teklif geneli indirim tutarı (discountPercent ile) */
  discountAmount: number;
  /** total - discountAmount (KDV hariç) */
  totalAfterDiscount: number;
  /** Teklif indirimi uygulandıktan sonraki KDV (indirim her satıra oransal dağıtılır) */
  totalVat: number;
  /** Ödenecek genel toplam = totalAfterDiscount + totalVat */
  totalWithVat: number;
}

/**
 * Teklifin tüm toplamlarının tek kaynağı. İstemci (detay sayfası, önizleme, PDF)
 * bu alanları hesaplamadan olduğu gibi gösterir.
 *
 * KDV, teklif indirimi düşüldükten sonraki tutar üzerinden hesaplanır: indirim,
 * satır tutarları oranında dağıtılmış kabul edilir, böylece her satırın KDV matrahı
 * aynı oranda küçülür.
 */
export function computeQuoteSummary(rooms: QuoteRoom[], discountPercent: number = 0): QuoteSummary {
  const pct = Math.min(Math.max(discountPercent || 0, 0), 100);
  const ratio = 1 - pct / 100;

  let subtotal = 0;
  let vatBeforeDiscount = 0;

  for (const room of rooms ?? []) {
    for (const item of room.items ?? []) {
      const lineTotal = item.totalPrice ?? 0;
      subtotal += lineTotal;
      const vatRate = item.vatRate;
      if (vatRate !== undefined && vatRate !== null && vatRate >= 0) {
        vatBeforeDiscount += lineTotal * (vatRate / 100);
      }
    }
  }

  const total = round2(subtotal);
  const totalAfterDiscount = round2(subtotal * ratio);
  const discountAmount = round2(total - totalAfterDiscount);
  const totalVat = round2(vatBeforeDiscount * ratio);
  const totalWithVat = round2(totalAfterDiscount + totalVat);

  return { total, discountAmount, totalAfterDiscount, totalVat, totalWithVat };
}

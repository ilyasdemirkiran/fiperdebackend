import type { QuoteRoom } from "@/types/quotes/quote";

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface QuoteSummary {
  /** Uygulanan yüzde; tutar olarak girilen indirimde tutarın güncel toplamdaki karşılığı */
  discountPercent: number;
  /** Satır indirimleri düşülmüş, KDV hariç ara toplam */
  total: number;
  /** Sepet indiriminden önceki KDV */
  vatBeforeDiscount: number;
  /** Sepet indiriminden önceki KDV dahil toplam = total + vatBeforeDiscount */
  totalBeforeDiscount: number;
  /** Sepet indirimi, KDV dahil toplamdan düşülen tutar = totalBeforeDiscount - totalWithVat */
  cartDiscountAmount: number;
  /** Ödenecek genel toplam (KDV dahil, sepet indirimi düşülmüş) */
  totalWithVat: number;
  /** İndirimin KDV hariç kısmı = total - totalAfterDiscount (eski istemciler gösterir) */
  discountAmount: number;
  /** Genel toplamın KDV hariç kısmı */
  totalAfterDiscount: number;
  /** Genel toplamın içindeki KDV = totalWithVat - totalAfterDiscount */
  totalVat: number;
}

/**
 * Teklifin tüm toplamlarının tek kaynağı. İstemci (detay sayfası, önizleme, PDF)
 * bu alanları hesaplamadan olduğu gibi gösterir.
 *
 * Sepet indirimi KDV dahil toplama uygulanır. İndirim satırlara oransal dağıtılmış
 * kabul edilir: KDV hariç kısım ve KDV aynı oranda küçülür.
 *
 * `fixedAmount` verilirse (tutar olarak girilen indirim) yüzdeye bakılmaz: toplam değişse de o tutar düşülür,
 * toplamı aşamaz.
 */
export function computeQuoteSummary(
  rooms: QuoteRoom[],
  discountPercent: number = 0,
  fixedAmount?: number | null
): QuoteSummary {

  let subtotal = 0;
  let vat = 0;

  for (const room of rooms ?? []) {
    for (const item of room.items ?? []) {
      const lineTotal = item.totalPrice ?? 0;
      subtotal += lineTotal;
      const vatRate = item.vatRate;
      if (vatRate !== undefined && vatRate !== null && vatRate >= 0) {
        vat += lineTotal * (vatRate / 100);
      }
    }
  }

  const total = round2(subtotal);
  const vatBeforeDiscount = round2(vat);
  const totalBeforeDiscount = round2(total + vatBeforeDiscount);
  // Genel toplam tek seferde yuvarlanır: girilen indirim tutarı kuruşu kuruşuna düşsün
  const isFixed = fixedAmount != null && fixedAmount > 0;
  const pct = isFixed
    ? totalBeforeDiscount > 0
      ? Math.min((fixedAmount / totalBeforeDiscount) * 100, 100)
      : 0
    : Math.min(Math.max(discountPercent || 0, 0), 100);
  const ratio = 1 - pct / 100;
  const totalWithVat = isFixed
    ? round2(Math.max(totalBeforeDiscount - fixedAmount, 0))
    : round2(totalBeforeDiscount * ratio);
  const cartDiscountAmount = round2(totalBeforeDiscount - totalWithVat);
  const totalAfterDiscount = round2(total * ratio);
  const discountAmount = round2(total - totalAfterDiscount);
  const totalVat = round2(totalWithVat - totalAfterDiscount);

  return {
    discountPercent: pct,
    total,
    vatBeforeDiscount,
    totalBeforeDiscount,
    cartDiscountAmount,
    totalWithVat,
    discountAmount,
    totalAfterDiscount,
    totalVat,
  };
}

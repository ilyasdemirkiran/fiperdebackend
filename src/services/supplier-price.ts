import type {Currency} from "@/types/currency";
import type {PriceRule} from "@/types/supplier/supplier_link";

/**
 * Liste fiyatından perdecinin alış fiyatı. Kuruş ve yüzde-yüzde tamsayılarıyla hesaplanır (kayan nokta 10,605'i
 * aşağı yuvarlamasın); yarım kuruş yukarı yuvarlanır. Sonuç sıfır ya da altı olabilir, çağıran reddeder.
 * İstemcideki önizleme aynı hesabı yapar: fisolid `lib/utils/supplierPrice.ts`.
 */
export function applyPriceRule(price: number, currency: Currency, rule: PriceRule): number {
  const cents = Math.round(price * 100);
  if (rule.type === "none") return cents / 100;
  const sign = rule.direction === "increase" ? 1 : -1;
  if (rule.type === "percent") {
    const basisPoints = 10_000 + sign * Math.round(rule.value * 100);
    return Math.floor((cents * basisPoints + 5_000) / 10_000) / 100;
  }
  return (cents + sign * Math.round((rule.amounts[currency] ?? 0) * 100)) / 100;
}

/** Bu farkla sıfır ya da altı fiyata düşen ürünler */
export const productsBelowZero = <T extends {price: number; currency: Currency}>(products: T[], rule: PriceRule): T[] =>
  products.filter((product) => applyPriceRule(product.price, product.currency, rule) <= 0);

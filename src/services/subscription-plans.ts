import type {SubscriptionPlan} from "@/types/subscription/subscription";

type PlanDetails = {
  /** PayTR'den tahsil edilen tutar: kuruş, %20 KDV dahil */
  amountKurus: number;
  /** Aboneliğin süresi (gün) */
  days: number;
  /** PayTR ödeme sayfasındaki sepet satırı */
  basketName: string;
};

/**
 * Abonelik planlarının tutarı ve süresi: tek yerden.
 * KDV hariç fiyatlar 750 ₺ / 3.600 ₺ / 6.000 ₺; aynı tutarlar uygulamanın abonelik ekranında (fisolid
 * lib/utils/subscriptionPlans.ts) ve tanıtım sitesinde (fisoftapp components/site/pricing.ts) yazar, birlikte değişmelidir.
 */
export const SUBSCRIPTION_PLANS: Record<SubscriptionPlan, PlanDetails> = {
  monthly: {amountKurus: 90_000, days: 30, basketName: "Fi-Perde Aylık Abonelik"},
  semiannual: {amountKurus: 432_000, days: 183, basketName: "Fi-Perde 6 Aylık Abonelik"},
  yearly: {amountKurus: 720_000, days: 365, basketName: "Fi-Perde Yıllık Abonelik"},
};

/**
 * PayTR bildirimi planı taşımaz, yalnızca tutarı taşır: tutarın yettiği en uzun plan verilir.
 * Eski fiyattan başlatılmış ödemeler de doğru eşleşir (1.800 ₺ → aylık, 18.000 ₺ → yıllık).
 */
export function planForAmount(amountKurus: number): SubscriptionPlan {
  if (amountKurus >= SUBSCRIPTION_PLANS.yearly.amountKurus) return "yearly";
  if (amountKurus >= SUBSCRIPTION_PLANS.semiannual.amountKurus) return "semiannual";
  return "monthly";
}

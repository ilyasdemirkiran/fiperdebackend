/** Yönetim paneli → İstatistik sekmesi (GET /management/statistics). Günler Türkiye saatiyle YYYY-MM-DD. */

export const STATISTICS_PERIODS = [7, 30, 90] as const;
export type StatisticsPeriod = (typeof STATISTICS_PERIODS)[number];

/** Bir firmanın kendi veritabanından okunan ham kullanım verisi */
export interface CompanyUsageFacts {
  /** Demo firmadan kopyalanan örnek kayıtlar hariç */
  customers: number;
  quotes: number;
  sales: number;
  ownProducts: number;
  /** Katalogdaki tüm ürünler (örnekler dahil) */
  products: number;
  /** Gün + yol başına ziyaret sayısı (sudo hariç) */
  visits: { day: string; path: string; count: number }[];
  /** API isteği olan günler (sudo hariç; kayıtlar 30 gün saklanır) */
  apiDays: string[];
}

export interface StatisticsCompanyInput extends CompanyUsageFacts {
  companyId: string;
  name: string;
  createdDay: string;
  hasPassword: boolean;
  notesCount: number;
  subscriptionEndDay: string | null;
}

export type StatisticsExclusionReason = "demo" | "manual" | "no_users";

export interface StatisticsCompany {
  companyId: string;
  name: string;
  createdDay: string;
  activeDays: number;
  lastActiveDay: string | null;
  customers: number;
  quotes: number;
  sales: number;
  products: number;
  notesCount: number;
  hasPassword: boolean;
  subscriptionEndDay: string | null;
}

export type StatisticsStepKey =
  | "signed_up" | "opened" | "own_customer" | "own_quote" | "own_sale" | "own_product" | "returned" | "subscription_page";

export interface ManagementStatistics {
  days: StatisticsPeriod;
  /** ISO */
  generatedAt: string;
  summary: {
    companies: number;
    signups: number;
    previousSignups: number;
    activeToday: number;
    activeInPeriod: number;
    /** Dönemde kayıt olup kayıt gününden sonra da gelen / gelebilecek kadar zaman geçmiş firmalar */
    returned: number;
    returnEligible: number;
    subscriptionVisitors: number;
    activeSubscriptions: number;
    trialOver: number;
    withoutPassword: number;
    signupsWithoutNote: number;
  };
  steps: { key: StatisticsStepKey; companies: number }[];
  pages: { path: string; companies: number; visits: number }[];
  daily: { day: string; signups: number; activeCompanies: number }[];
  companies: StatisticsCompany[];
  excluded: { companyId: string; name: string; reason: StatisticsExclusionReason }[];
}

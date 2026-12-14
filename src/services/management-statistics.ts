import type {
  ManagementStatistics,
  StatisticsCompanyInput,
  StatisticsPeriod,
} from "@/types/management/statistics";

/** Uygulamada gösterilen deneme süresi (gün) */
export const TRIAL_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;
const TURKEY_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Anın Türkiye saatindeki günü (YYYY-MM-DD); sunucu UTC çalışır */
export function turkeyDay(date: Date): string {
  return new Date(date.getTime() + TURKEY_OFFSET_MS).toISOString().slice(0, 10);
}

export function shiftDay(day: string, amount: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + amount * DAY_MS).toISOString().slice(0, 10);
}

/** Aynı ekranın farklı kayıtları tek satırda toplansın: kimlikler ve takvim günleri `:id` olur */
export function normalizeVisitPath(path: string): string {
  const clean = path.split(/[?#]/)[0]!.replace(/\/+$/, "") || "/";
  return clean.replace(/\/(?:[0-9a-f]{24}|[0-9a-f-]{36}|\d{4}-\d{2}-\d{2})(?=\/|$)/gi, "/:id");
}

const isSubscriptionPath = (path: string) => path === "/subscription" || path.startsWith("/subscription/");

export function computeStatistics(
  inputs: StatisticsCompanyInput[],
  days: StatisticsPeriod,
  now: Date = new Date(),
): Omit<ManagementStatistics, "excluded"> {
  const today = turkeyDay(now);
  const from = shiftDay(today, -(days - 1));
  const previousFrom = shiftDay(from, -days);

  const rows = inputs.map((input) => {
    const activeDays = new Set([...input.visits.map((v) => v.day), ...input.apiDays]);
    return {
      input,
      activeDays,
      lastActiveDay: [...activeDays].sort().at(-1) ?? null,
      returned: [...activeDays].some((day) => day > input.createdDay),
      visitedSubscription: input.visits.some((v) => isSubscriptionPath(v.path)),
      subscribed: input.subscriptionEndDay !== null && input.subscriptionEndDay >= today,
    };
  });
  type Row = (typeof rows)[number];
  const count = (list: Row[], test: (row: Row) => boolean) => list.filter(test).length;

  const cohort = rows.filter((r) => r.input.createdDay >= from);
  const eligible = cohort.filter((r) => r.input.createdDay < today);

  const pages = new Map<string, { companies: Set<string>; visits: number }>();
  for (const { input } of rows) {
    for (const visit of input.visits) {
      if (visit.day < from) continue;
      const path = normalizeVisitPath(visit.path);
      const page = pages.get(path) ?? { companies: new Set<string>(), visits: 0 };
      page.companies.add(input.companyId);
      page.visits += visit.count;
      pages.set(path, page);
    }
  }

  return {
    days,
    generatedAt: now.toISOString(),
    summary: {
      companies: rows.length,
      signups: cohort.length,
      previousSignups: count(rows, (r) => r.input.createdDay >= previousFrom && r.input.createdDay < from),
      activeToday: count(rows, (r) => r.activeDays.has(today)),
      activeInPeriod: count(rows, (r) => r.lastActiveDay !== null && r.lastActiveDay >= from),
      returned: count(eligible, (r) => r.returned),
      returnEligible: eligible.length,
      subscriptionVisitors: count(rows, (r) => r.input.visits.some((v) => v.day >= from && isSubscriptionPath(v.path))),
      activeSubscriptions: count(rows, (r) => r.subscribed),
      trialOver: count(rows, (r) => !r.subscribed && r.input.createdDay < shiftDay(today, -TRIAL_DAYS)),
      withoutPassword: count(rows, (r) => !r.input.hasPassword),
      signupsWithoutNote: count(cohort, (r) => r.input.notesCount === 0),
    },
    steps: [
      { key: "signed_up", companies: cohort.length },
      { key: "opened", companies: count(cohort, (r) => r.activeDays.size > 0) },
      { key: "own_customer", companies: count(cohort, (r) => r.input.customers > 0) },
      { key: "own_quote", companies: count(cohort, (r) => r.input.quotes > 0) },
      { key: "own_sale", companies: count(cohort, (r) => r.input.sales > 0) },
      { key: "own_product", companies: count(cohort, (r) => r.input.ownProducts > 0) },
      { key: "returned", companies: count(cohort, (r) => r.returned) },
      { key: "subscription_page", companies: count(cohort, (r) => r.visitedSubscription) },
    ],
    pages: [...pages.entries()]
      .map(([path, page]) => ({ path, companies: page.companies.size, visits: page.visits }))
      .sort((a, b) => b.companies - a.companies || b.visits - a.visits),
    daily: Array.from({ length: days }, (_, index) => {
      const day = shiftDay(from, index);
      return {
        day,
        signups: count(rows, (r) => r.input.createdDay === day),
        activeCompanies: count(rows, (r) => r.activeDays.has(day)),
      };
    }),
    companies: rows.map((r) => ({
      companyId: r.input.companyId,
      name: r.input.name,
      createdDay: r.input.createdDay,
      activeDays: r.activeDays.size,
      lastActiveDay: r.lastActiveDay,
      customers: r.input.customers,
      quotes: r.input.quotes,
      sales: r.input.sales,
      products: r.input.products,
      notesCount: r.input.notesCount,
      hasPassword: r.input.hasPassword,
      subscriptionEndDay: r.input.subscriptionEndDay,
    })),
  };
}

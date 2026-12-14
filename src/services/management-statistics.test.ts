import {describe, expect, it, mock} from "bun:test";
import {ObjectId} from "mongodb";
import {computeStatistics, normalizeVisitPath, turkeyDay} from "./management-statistics";
import {StatisticsService} from "./statistics.service";
import type {StatisticsCompanyInput} from "@/types/management/statistics";

const now = new Date("2026-12-14T12:00:00Z");

const company = (over: Partial<StatisticsCompanyInput>): StatisticsCompanyInput => ({
  companyId: "c", name: "C", createdDay: "2026-12-10", hasPassword: true, notesCount: 0, subscriptionEndDay: null,
  customers: 0, quotes: 0, sales: 0, ownProducts: 0, products: 24, visits: [], apiDays: [], ...over,
});
const step = (s: ReturnType<typeof computeStatistics>, key: string) => s.steps.find((x) => x.key === key)!.companies;

describe("management statistics", () => {
  it("uses Turkey days and groups record pages", () => {
    expect(turkeyDay(new Date("2026-12-13T21:30:00Z"))).toBe("2026-12-14");
    expect(normalizeVisitPath("/customers/6b1c4b78bde584d6435bd6d0/sales?x=1")).toBe("/customers/:id/sales");
    expect(normalizeVisitPath("/")).toBe("/");
  });

  it("counts a return only on a day after signup, and only for companies that had the chance", () => {
    const s = computeStatistics([
      company({companyId: "a", visits: [{day: "2026-12-10", path: "/", count: 3}]}),
      company({companyId: "b", apiDays: ["2026-12-10", "2026-12-12"]}),
      company({companyId: "new", createdDay: "2026-12-14", apiDays: ["2026-12-14"]}),
    ], 30, now);
    expect(s.summary.returned).toBe(1);
    expect(s.summary.returnEligible).toBe(2);
    expect(s.summary.activeToday).toBe(1);
    expect(step(s, "opened")).toBe(3);
  });

  it("separates the period from the one before it", () => {
    const s = computeStatistics([
      company({companyId: "a", createdDay: "2026-12-08", customers: 1}),
      company({companyId: "b", createdDay: "2026-12-07", customers: 1}),
    ], 7, now);
    expect(s.summary.signups).toBe(1);
    expect(s.summary.previousSignups).toBe(1);
    expect(step(s, "own_customer")).toBe(1);
    expect(s.daily).toHaveLength(7);
    expect(s.daily.at(-1)!.day).toBe("2026-12-14");
  });

  it("treats a trial as over after 14 days without an active subscription", () => {
    const s = computeStatistics([
      company({companyId: "a", createdDay: "2026-11-30"}),
      company({companyId: "b", createdDay: "2026-11-29"}),
      company({companyId: "c", createdDay: "2026-06-01", subscriptionEndDay: "2027-06-24"}),
      company({companyId: "d", createdDay: "2026-06-01", subscriptionEndDay: "2026-12-01"}),
    ], 30, now);
    expect(s.summary.trialOver).toBe(2);
    expect(s.summary.activeSubscriptions).toBe(1);
  });

  it("counts companies per page once and finds subscription visitors", () => {
    const s = computeStatistics([
      company({companyId: "a", visits: [
        {day: "2026-12-10", path: "/customers/6b1c4b78bde584d6435bd6d0", count: 2},
        {day: "2026-12-11", path: "/customers/6b1c4b78bde584d6435bd6d1", count: 1},
        {day: "2026-12-11", path: "/subscription", count: 1},
      ]}),
    ], 30, now);
    expect(s.pages[0]).toEqual({path: "/customers/:id", companies: 1, visits: 3});
    expect(s.summary.subscriptionVisitors).toBe(1);
  });

  it("leaves demo, marked and user-less companies out", async () => {
    const ids = Array.from({length: 4}, () => new ObjectId());
    const repository = {
      findCompanies: mock(async () => [
        {_id: ids[0], name: "Real"}, {_id: ids[1], name: "Demo", isDemo: true},
        {_id: ids[2], name: "Own", excludedFromStatistics: true}, {_id: ids[3], name: "Empty"},
      ]),
      findUserFacts: mock(async () => new Map(ids.slice(0, 3).map((id) => [id.toString(), {users: 1, hasPassword: false}]))),
      findSubscriptionEnds: mock(async () => new Map()),
      findUsage: mock(async () => company({})),
    };
    const s = await new StatisticsService(repository as any, {countByCompany: async () => new Map()} as any).getStatistics(30);
    expect(s.companies.map((c) => c.name)).toEqual(["Real"]);
    expect(s.summary.withoutPassword).toBe(1);
    expect(s.excluded.map((e) => e.reason)).toEqual(["demo", "manual", "no_users"]);
    expect(repository.findUsage).toHaveBeenCalledTimes(1);
  });
});

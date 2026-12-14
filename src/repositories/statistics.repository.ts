import {ObjectId} from "mongodb";
import {
  getCompaniesCollection,
  getCompanyProductsCollection,
  getSubscriptionCollection,
  getUserCredentialsCollection,
  getUsersCollection,
} from "@/repositories/collections/core.collections";
import {
  getApiRequestLogsCollection,
  getCustomersCollection,
  getPageVisitsCollection,
  getSalesCollection,
} from "@/repositories/collections/customer.collections";
import {getQuotesCollection} from "@/repositories/collections/quote.collections";
import type {CompanyUsageFacts} from "@/types/management/statistics";
import type {Company} from "@/types/company/company";

/** Kaydın anı (`createdAt._seconds`) → Türkiye günü. `date` alanı sunucu saatiyle (UTC) yazıldığı için kullanılmaz. */
const turkeyDayExpression = {
  $dateToString: {
    format: "%Y-%m-%d",
    date: {$toDate: {$multiply: ["$createdAt._seconds", 1000]}},
    timezone: "+03:00",
  },
};

export class StatisticsRepository {
  async setExcluded(companyId: string, excluded: boolean): Promise<boolean> {
    const result = await getCompaniesCollection().updateOne(
      {_id: new ObjectId(companyId)},
      {$set: {excludedFromStatistics: excluded}},
    );
    return result.matchedCount > 0;
  }

  async findCompanies(): Promise<Company[]> {
    return getCompaniesCollection().find({}).toArray();
  }

  /** Firma → sudo olmayan kullanıcı sayısı ve aralarında şifresi olan var mı */
  async findUserFacts(): Promise<Map<string, { users: number; hasPassword: boolean }>> {
    const [users, credentials] = await Promise.all([
      getUsersCollection().find({role: {$ne: "sudo"}}, {projection: {_id: 1, companyId: 1}}).toArray(),
      getUserCredentialsCollection()
        .find({passwordHash: {$type: "string"}}, {projection: {_id: 1}})
        .toArray(),
    ]);
    const withPassword = new Set(credentials.map((c) => String(c._id)));
    const facts = new Map<string, { users: number; hasPassword: boolean }>();
    for (const user of users) {
      if (!user.companyId) continue;
      const fact = facts.get(user.companyId) ?? {users: 0, hasPassword: false};
      fact.users += 1;
      fact.hasPassword ||= withPassword.has(String(user._id));
      facts.set(user.companyId, fact);
    }
    return facts;
  }

  /** Firma → en geç biten aboneliğin bitişi (bir firmada birden çok kayıt olabiliyor) */
  async findSubscriptionEnds(): Promise<Map<string, Date>> {
    const subscriptions = await getSubscriptionCollection()
      .find({status: "active"}, {projection: {companyId: 1, subscriptionEndDate: 1}})
      .toArray();
    const ends = new Map<string, Date>();
    for (const {companyId, subscriptionEndDate} of subscriptions) {
      const current = ends.get(companyId);
      if (!current || current < subscriptionEndDate) ends.set(companyId, subscriptionEndDate);
    }
    return ends;
  }

  /**
   * Demo firmadan kopyalanan kayıtlar `_id`'lerini korur; firmanın kendi `_id`'sinden büyük olanlar
   * kayıttan sonra girilmiştir. (`createdAt` yerine `_id`: eski tekliflerde `createdAt` güvenilir değil.)
   */
  async findUsage(companyId: string): Promise<CompanyUsageFacts> {
    const own = {_id: {$gt: new ObjectId(companyId)}};
    const visitor = {userRole: {$ne: "sudo"}};

    const [customers, quotes, sales, ownProducts, products, visits, apiDays] = await Promise.all([
      getCustomersCollection(companyId).countDocuments(own as any),
      getQuotesCollection(companyId).countDocuments(own as any),
      getSalesCollection(companyId).countDocuments(own as any),
      getCompanyProductsCollection(companyId).countDocuments({...own, sourceProductId: {$exists: false}} as any),
      getCompanyProductsCollection(companyId).countDocuments({}),
      getPageVisitsCollection(companyId)
        .aggregate<{ _id: { day: string; path: string }; count: number }>([
          {$match: visitor},
          {$group: {_id: {day: turkeyDayExpression, path: "$path"}, count: {$sum: 1}}},
        ])
        .toArray(),
      getApiRequestLogsCollection(companyId)
        .aggregate<{ _id: string }>([{$match: visitor}, {$group: {_id: turkeyDayExpression}}])
        .toArray(),
    ]);

    return {
      customers,
      quotes,
      sales,
      ownProducts,
      products,
      visits: visits.map(({_id, count}) => ({day: _id.day, path: _id.path, count})),
      apiDays: apiDays.map(({_id}) => _id),
    };
  }
}

import {ClientSession, Collection, ObjectId} from "mongodb";
import type {Quote} from "@/types/quotes/quote";
import {logger} from "@/utils/logger";
import {Timestamp} from "firebase-admin/firestore";
import {getCountersCollection, getQuotesCollection} from "@/repositories/collections/quote.collections";

export class QuoteRepository {
  private getCollection(companyId: string): Collection<Quote> {
    return getQuotesCollection(companyId);
  }

  async create(companyId: string, quote: Quote): Promise<Quote> {
    try {
      const collection = this.getCollection(companyId);
      await collection.insertOne(quote as any);
      logger.info("Quote created", {quoteId: quote._id, companyId});
      return quote;
    } catch (error) {
      logger.error("Failed to create quote", error);
      throw error;
    }
  }

  async findById(companyId: string, id: string): Promise<Quote | null> {
    try {
      const collection = this.getCollection(companyId);
      return await collection.findOne({_id: new ObjectId(id)} as any);
    } catch (error) {
      logger.error("Failed to find quote by ID", error);
      throw error;
    }
  }

  async findAll(
    companyId: string,
    filter: { creatorId?: string } = {}
  ): Promise<Quote[]> {
    try {
      const collection = this.getCollection(companyId);
      const query: any = {};
      if (filter.creatorId) {
        query.creatorId = filter.creatorId;
      }
      return await collection.find(query).sort({createdAt: -1}).toArray();
    } catch (error) {
      logger.error("Failed to fetch quotes", error);
      throw error;
    }
  }

  /**
   * Silinen müşterinin tekliflerinden müşteri bağlantısını kaldırır; teklif ve `customerName` kalır
   * (teklif, müşterisi olmayan teklif olarak listede görünmeye devam eder).
   */
  async unlinkCustomer(companyId: string, customerId: string, session?: ClientSession): Promise<number> {
    const ids: unknown[] = [customerId];
    if (ObjectId.isValid(customerId)) ids.push(new ObjectId(customerId));
    const result = await this.getCollection(companyId).updateMany(
      {customerId: {$in: ids}} as any,
      {$unset: {customerId: ""}},
      {session}
    );
    return result.modifiedCount;
  }

  /** Müşteri + durum başına teklif sayısı (müşteri listesi filtreleri için; teklif gövdesi taşınmaz) */
  async countByCustomerAndStatus(
    companyId: string,
    filter: { creatorId?: string } = {}
  ): Promise<{ customerId: string; status: string; count: number }[]> {
    const match: any = {customerId: {$nin: [null, ""]}};
    if (filter.creatorId) match.creatorId = filter.creatorId;
    const rows = await this.getCollection(companyId)
      .aggregate<{ _id: { customerId: string; status: string }; count: number }>([
        {$match: match},
        {$group: {_id: {customerId: "$customerId", status: "$status"}, count: {$sum: 1}}},
      ])
      .toArray();
    return rows.map((r) => ({customerId: String(r._id.customerId), status: r._id.status, count: r.count}));
  }

  async update(
    companyId: string,
    id: string,
    updates: Partial<Quote>,
    session?: ClientSession
  ): Promise<Quote | null> {
    try {
      const collection = this.getCollection(companyId);
      const result = await collection.findOneAndUpdate(
        {_id: new ObjectId(id)} as any,
        {$set: {...updates, updatedAt: Timestamp.now()}},
        {returnDocument: "after", session}
      );

      if (result) {
        logger.info("Quote updated", {quoteId: id, companyId});
      }

      return result;
    } catch (error) {
      logger.error("Failed to update quote", error);
      throw error;
    }
  }

  async delete(companyId: string, id: string): Promise<boolean> {
    try {
      const collection = this.getCollection(companyId);
      const result = await collection.deleteOne({_id: new ObjectId(id)} as any);
      return result.deletedCount > 0;
    } catch (error) {
      logger.error("Failed to delete quote", error);
      throw error;
    }
  }

  /** Tekliflerdeki en büyük sıra numarası ("QT-2026-0042" → 42); sayaç bunun gerisinde kalamaz */
  private async maxQuoteSequence(companyId: string): Promise<number> {
    const quotes = await this.getCollection(companyId)
      .find({}, {projection: {quoteNumber: 1}})
      .toArray();
    return quotes.reduce((max, q) => Math.max(max, Number(/(\d+)$/.exec(q.quoteNumber ?? "")?.[1] ?? 0)), 0);
  }

  /**
   * Sıradaki teklif numarası. Teklif sayısından üretilmez: silinen teklifin numarası yeniden verilmesin.
   * Sayaç tek işlemde artar, aynı anda açılan iki teklif aynı numarayı alamaz.
   */
  async getNextQuoteNumber(companyId: string): Promise<string> {
    try {
      const existing = await this.maxQuoteSequence(companyId);
      const next = () =>
        getCountersCollection(companyId).findOneAndUpdate(
          {_id: "quote"},
          [{$set: {seq: {$add: [{$max: [{$ifNull: ["$seq", 0]}, existing]}, 1]}}}],
          {upsert: true, returnDocument: "after"}
        );
      // Firmanın ilk iki teklifi aynı anda açılırsa iki upsert çakışabilir; ikinci deneme var olan sayacı artırır
      const counter = await next().catch((error) => {
        if (error?.code === 11000) return next();
        throw error;
      });
      return `QT-${new Date().getFullYear()}-${String(counter!.seq).padStart(4, "0")}`;
    } catch (error) {
      logger.error("Failed to get next quote number", error);
      throw error;
    }
  }
}

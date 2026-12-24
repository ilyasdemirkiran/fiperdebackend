import type { Collection } from "mongodb";
import type { CurrencyRatesDb, TCMBXmlResponse } from "@/types/quotes/quote";
import { getCurrencyRatesCollection } from "@/repositories/collections/core.collections";

/** Son başarılı TCMB kuru: tüm firmalar için ortak, tek kayıt */
export class CurrencyRateRepository {
  private getCollection(): Collection<CurrencyRatesDb> {
    return getCurrencyRatesCollection();
  }

  async findLatest(): Promise<CurrencyRatesDb | null> {
    return await this.getCollection().findOne({ _id: "tcmb" });
  }

  async saveLatest(rates: TCMBXmlResponse): Promise<void> {
    await this.getCollection().updateOne({ _id: "tcmb" }, { $set: { rates, fetchedAt: new Date() } }, { upsert: true });
  }
}

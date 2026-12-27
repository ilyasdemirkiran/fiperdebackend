import type {Collection} from "mongodb";
import type {Quote, QuoteItemLabel} from "@/types/quotes/quote";
import {getDatabaseForCompany} from "@/config/database";

export const QUOTE_COLLECTION = {
  quotes: "quotes",
  quoteItemLabel: "quote_item_label",
  counters: "counters",
}

export function getQuotesCollection(companyId: string): Collection<Quote> {
  return getDatabaseForCompany(companyId)
    .collection<Quote>(QUOTE_COLLECTION.quotes);
}

/** Firma içi artan sayaçlar (`_id: "quote"` → son verilen teklif numarası) */
export function getCountersCollection(companyId: string): Collection<{ _id: string; seq: number }> {
  return getDatabaseForCompany(companyId)
    .collection<{ _id: string; seq: number }>(QUOTE_COLLECTION.counters);
}

export function getQuoteItemLabelCollection(companyId: string): Collection<QuoteItemLabel> {
  return getDatabaseForCompany(companyId)
    .collection<QuoteItemLabel>(QUOTE_COLLECTION.quoteItemLabel);
}
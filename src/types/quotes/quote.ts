import { z } from "zod";
import { currencySchema } from "@/types/currency";
import { timestampSchema } from "@/types/timestamp";
import { ObjectId } from "mongodb";
import { Timestamp } from "firebase-admin/firestore";

export const quoteStatusSchema = z.enum(["draft", "sent_for_approval", "approved", "denied"]);
export type QuoteStatus = z.infer<typeof quoteStatusSchema>;

/** Bir kalemde girilebilecek en büyük miktar (metre/adet); yanlış yazılan 1e12 gibi değerler toplamları bozmasın */
export const MAX_ITEM_QUANTITY = 100_000;
const maxQuantityMessage = "Miktar en fazla 100.000 olabilir";

/** Birim fiyat: eksi olamaz; üst sınır yanlış yazılan sayılar toplamları bozmasın diye */
const priceSchema = z.number().min(0, "Fiyat eksi olamaz").max(1_000_000_000, "Fiyat en fazla 1.000.000.000 olabilir");

export const quoteItemDiscountTypeSchema = z.enum(["percentage", "amount"]);
export type QuoteItemDiscountType = z.infer<typeof quoteItemDiscountTypeSchema>;

/**
 * Ölçüyle fiyatlanan satır. Ölçüler cm, `count` aynı ölçüden kaç tane olduğu.
 * m2: en × boy · pleat: en × pile sıklığı + dikiş payı (metre). Alan yoksa satır adetle fiyatlanır.
 */
const measureLengthSchema = z.number().positive().max(10_000, "Ölçü en fazla 10.000 cm olabilir");
/** Dikiş payı, cm: pileli ene bir kez eklenir */
const measureSeamSchema = z.number().min(0).max(1_000, "Dikiş payı en fazla 1.000 cm olabilir");
const measureCountSchema = z.number().int().positive().max(MAX_ITEM_QUANTITY, maxQuantityMessage);
export const quoteItemMeasureSchema = z.discriminatedUnion("unit", [
  z.object({ unit: z.literal("m2"), width: measureLengthSchema, height: measureLengthSchema, count: measureCountSchema }),
  z.object({ unit: z.literal("pleat"), width: measureLengthSchema, pleat: z.number().min(1).max(10), seam: measureSeamSchema.optional(), count: measureCountSchema }),
]);
export type QuoteItemMeasure = z.infer<typeof quoteItemMeasureSchema>;

/** Ürün grubundan gelen birim: ölçü girilene kadar satır bu birimle açılır (fiyatı etkilemez) */
export const quoteItemUnitHintSchema = z.object({ unit: z.enum(["m2", "pleat"]), pleat: z.number().min(1).max(10).optional() });
export type QuoteItemUnitHint = z.infer<typeof quoteItemUnitHintSchema>;

/**
 * En az faturalanan en / boy (cm) ve alan (m²): m²'li grubun ayarı ürün eklenirken satıra kopyalanır. Grup sonradan değişse de
 * var olan teklifin tutarı değişmez; alan yoksa (eski ya da manuel satır) minimum uygulanmaz.
 */
export const quoteItemMinSizeSchema = z.object({
  width: measureLengthSchema.optional(),
  height: measureLengthSchema.optional(),
  /** m², perde başına; kenarlar tamamlandıktan sonra */
  area: z.number().positive().max(10_000).optional(),
});
export type QuoteItemMinSize = z.infer<typeof quoteItemMinSizeSchema>;

export const quoteItemSchema = z.object({
  id: z.string(), // Local ID within the quote/room
  productId: z.custom<ObjectId>().optional(),
  name: z.string(),
  publicName: z.string().default(""),
  description: z.string().max(300, "Açıklama en fazla 300 karakter olabilir").optional(),
  quantity: z.number().min(0).default(0), // Fiyatla çarpılan miktar: adet, m² ya da metre (measure varsa ondan hesaplanır)
  measure: quoteItemMeasureSchema.optional(),
  unitHint: quoteItemUnitHintSchema.optional(),
  minSize: quoteItemMinSizeSchema.optional(),
  unitPrice: z.number(), // Original price in originalCurrency
  originalCurrency: currencySchema,
  convertedUnitPrice: z.number(), // Price in quote base currency (using conversion rate)
  discountType: quoteItemDiscountTypeSchema.optional(), // "percentage" or "amount" (amount is in originalCurrency)
  discountValue: z.number().min(0).optional(), // discount rate (e.g. 10 for 10%) or discount amount per unit in originalCurrency
  discountAmount: z.number().default(0), // Total discount for this item line in quote base currency
  vatRate: z.number().min(0, "KDV oranı 0 veya daha büyük olmalıdır").max(100, "KDV oranı en fazla 100 olabilir").optional(), // KDV oranı (%0, %1, %10, %20 vb.)
  vatAmount: z.number().default(0).optional(), // KDV tutarı (quote baz para biriminde)
  totalPriceWithVat: z.number().optional(), // KDV dahil toplam tutar
  totalPrice: z.number(), // quantity * convertedUnitPrice - discountAmount (in quote base currency)
});
export type QuoteItem = z.infer<typeof quoteItemSchema>;

export const quoteItemLabelSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type QuoteItemLabel = z.infer<typeof quoteItemLabelSchema>;

export const quoteRoomSchema = z.object({
  id: z.string(), // Unique ID within the quote
  name: z.string(),
  items: z.array(quoteItemSchema).default([]),
  total: z.number().default(0),
  totalVat: z.number().default(0).optional(),
  totalWithVat: z.number().default(0).optional(),
});
export type QuoteRoom = z.infer<typeof quoteRoomSchema>;

export const quoteConversionSchema = z.record(currencySchema, z.number()).default({
  TRY: 1,
  USD: 1,
  EUR: 1
});
export type QuoteConversion = z.infer<typeof quoteConversionSchema>;

export const quoteSchema = z.object({
  _id: z.custom<ObjectId>().optional(),
  companyId: z.string(),
  quoteNumber: z.string(),
  customerId: z.custom<ObjectId>().optional(),
  customerName: z.string().optional(),
  creatorId: z.string(),
  creatorName: z.string().optional(),
  currency: currencySchema,
  conversions: quoteConversionSchema,
  rooms: z.array(quoteRoomSchema).default([]),
  status: quoteStatusSchema.default("draft"),
  // Toplamlar computeQuoteSummary (services/quote-summary.ts) ile hesaplanır.
  total: z.number().default(0), // KDV hariç ara toplam (satır indirimleri düşülmüş)
  totalVat: z.number().default(0).optional(), // Teklif indirimi sonrası KDV
  totalWithVat: z.number().default(0).optional(), // Ödenecek genel toplam = totalAfterDiscount + totalVat
  discountPercent: z.number().min(0).max(100).default(0), // Tutar olarak girilen indirimde güncel toplamdaki karşılığı
  /** Sepet indirimi tutar olarak girildiyse o tutar (teklif para birimi, KDV dahil): ürünler değişince sabit kalır */
  discountFixedAmount: z.number().min(0).nullish(),
  discountAmount: z.number().default(0).optional(), // Sepet indiriminin KDV hariç kısmı
  totalAfterDiscount: z.number().default(0), // KDV hariç, teklif indirimi düşülmüş
  vatBeforeDiscount: z.number().optional(), // Sepet indiriminden önceki KDV
  totalBeforeDiscount: z.number().optional(), // Sepet indiriminden önceki KDV dahil toplam
  cartDiscountAmount: z.number().optional(), // Sepet indirimi: KDV dahil toplamdan düşülen tutar
  // Fonksiyon olmalı: değer verilirse sunucunun açıldığı an tüm yeni tekliflere yazılır
  createdAt: timestampSchema.default(() => Timestamp.now()),
  updatedAt: timestampSchema.optional(),
});

export type Quote = z.infer<typeof quoteSchema>;

// Input schemas
/** 1 birimin teklif para birimindeki karşılığı: 0 ve eksi kur olmaz */
const conversionRateSchema = z.number().positive("Kur 0'dan büyük olmalı").max(1_000_000, "Kur en fazla 1.000.000 olabilir");
const conversionsInputSchema = z.record(currencySchema, conversionRateSchema).default({ TRY: 1, USD: 1, EUR: 1 });

export const createQuoteSchema = z.object({
  currency: currencySchema,
  conversions: conversionsInputSchema
});

export const updateQuoteCustomerSchema = z.object({
  customerId: z.string().optional(),
  newCustomer: z.object({
    name: z.string().min(2),
    surname: z.string().min(2),
    phoneNumber: z.string().optional(),
  }).optional(),
});

export const updateQuoteConversionsSchema = conversionsInputSchema;

const roomNameSchema = z.string().trim().min(1, "Oda adı boş olamaz").max(100, "Oda adı en fazla 100 karakter olabilir");

export const addRoomSchema = z.object({
  name: roomNameSchema,
});

export const addItemsToRoomSchema = z.object({
  items: z.array(z.object({
    productId: z.string(),
    quantity: z.number().min(0).max(MAX_ITEM_QUANTITY, maxQuantityMessage).default(0),
    customPrice: priceSchema.optional(), // If provided, overrides catalog price
    discountType: quoteItemDiscountTypeSchema.optional(),
    discountValue: z.number().min(0).optional(),
    description: z.string().max(300, "Açıklama en fazla 300 karakter olabilir").optional(),
    vatRate: z.number().min(0, "KDV oranı 0 veya daha büyük olmalıdır").max(100, "KDV oranı en fazla 100 olabilir").optional(),
  })),
});

export const updateQuoteItemSchema = z.object({
  quantity: z.number().positive().max(MAX_ITEM_QUANTITY, maxQuantityMessage).optional(),
  measure: quoteItemMeasureSchema.nullable().optional(), // null: adede dön
  customPrice: priceSchema.optional(),
  discountType: quoteItemDiscountTypeSchema.nullable().optional(),
  discountValue: z.number().min(0).nullable().optional(),
  description: z.string().max(300, "Açıklama en fazla 300 karakter olabilir").nullable().optional(),
  vatRate: z.number().min(0, "KDV oranı 0 veya daha büyük olmalıdır").max(100, "KDV oranı en fazla 100 olabilir").nullable().optional(),
});

export const updateRoomNameSchema = z.object({
  name: roomNameSchema,
});

export const addCustomItemSchema = z.object({
  name: z.string().trim().min(1).max(300),
  quantity: z.number().min(0).max(MAX_ITEM_QUANTITY, maxQuantityMessage).default(0),
  measure: quoteItemMeasureSchema.optional(), // Verilirse quantity ondan hesaplanır
  /** Ürün grubu: katalog ürünü gibi grubun birimi (`unitHint`) ve en az ölçüsü (`minSize`) satıra kopyalanır */
  categoryId: z.string().min(1).max(100).optional(),
  unitPrice: priceSchema,
  currency: currencySchema,
  discountType: quoteItemDiscountTypeSchema.optional(),
  discountValue: z.number().min(0).optional(),
  description: z.string().max(300, "Açıklama en fazla 300 karakter olabilir").optional(),
  vatRate: z.number().min(0, "KDV oranı 0 veya daha büyük olmalıdır").max(100, "KDV oranı en fazla 100 olabilir").optional(),
});

export const updateItemPublicNameSchema = z.object({
  publicName: z.string(),
});

export const updateItemDescriptionSchema = z.object({
  description: z.string().max(300, "Açıklama en fazla 300 karakter olabilir").nullable().optional(),
});

export const updateItemVatSchema = z.object({
  vatRate: z.number().min(0, "KDV oranı 0 veya daha büyük olmalıdır").max(100, "KDV oranı en fazla 100 olabilir").nullable().optional(),
  kdvRate: z.number().min(0, "KDV oranı 0 veya daha büyük olmalıdır").max(100, "KDV oranı en fazla 100 olabilir").nullable().optional(),
}).refine(data => data.vatRate !== undefined || data.kdvRate !== undefined, {
  message: "vatRate veya kdvRate belirtilmelidir",
});

/** Yüzde ya da tutar (teklif para birimi, KDV dahil toplamdan). Eski uygulama yalnızca yüzde gönderir; 0 indirimi kaldırır */
export const updateDiscountSchema = z.union([
  z.object({ discountFixedAmount: z.number().min(0).max(1_000_000_000_000) }),
  z.object({ discountPercent: z.number().min(0).max(100) }),
]);

export type CreateQuoteInput = z.infer<typeof createQuoteSchema>;
export type UpdateQuoteCustomerInput = z.infer<typeof updateQuoteCustomerSchema>;
export type UpdateQuoteConversionsInput = z.infer<typeof updateQuoteConversionsSchema>;
export type AddRoomInput = z.infer<typeof addRoomSchema>;
export type AddItemsToRoomInput = z.infer<typeof addItemsToRoomSchema>;
export type UpdateQuoteItemInput = z.infer<typeof updateQuoteItemSchema>;
export type UpdateRoomNameInput = z.infer<typeof updateRoomNameSchema>;
export type AddCustomItemInput = z.infer<typeof addCustomItemSchema>;
export type UpdateItemPublicNameInput = z.infer<typeof updateItemPublicNameSchema>;
export type UpdateItemDescriptionInput = z.infer<typeof updateItemDescriptionSchema>;
export type UpdateItemVatInput = z.infer<typeof updateItemVatSchema>;
export type UpdateDiscountInput = z.infer<typeof updateDiscountSchema>;

export interface TCMBCurrency {
  "@_CrossOrder": string | number;
  "@_Kod": string;
  "@_CurrencyCode": string;
  Unit: number;
  Isim: string;
  CurrencyName: string;
  ForexBuying: number;
  ForexSelling: number;
  BanknoteBuying?: number | string; // Bazı kurlarda boş gelebiliyor
  BanknoteSelling?: number | string;
  CrossRateUSD?: number | string;
  CrossRateOther?: number | string;
}

export interface TCMBXmlResponse {
  Tarih_Date: {
    "@_Tarih": string;
    "@_Date": string;
    "@_Bulten_No": string;
    Currency: TCMBCurrency[];
  };
}

/** Son başarılı TCMB yanıtı; sunucu yeniden başlayıp TCMB'ye ulaşamazsa bu kayıt kullanılır */
export interface CurrencyRatesDb {
  _id: "tcmb";
  rates: TCMBXmlResponse;
  fetchedAt: Date;
}

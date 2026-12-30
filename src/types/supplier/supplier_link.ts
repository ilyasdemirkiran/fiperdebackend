import {z} from "zod";
import type {ObjectId} from "mongodb";
import type {Timestamp} from "firebase-admin/firestore";

/** En fazla 2 hane; 1.15 gibi değerlerde kayan nokta hatasına takılmaz */
const hasMaxTwoDecimals = (value: number) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

const twoDecimals = z.number().positive().refine(hasMaxTwoDecimals, "En fazla 2 ondalık hane");
const directionSchema = z.enum(["increase", "discount"]);
const MAX_PERCENT = {increase: 500, discount: 99} as const;
const amount = twoDecimals.max(10_000_000).optional();

/** Perdeciye uygulanan fiyat farkı. Yalnızca tedarikçi görür; perdecinin veritabanına yazılmaz. */
export const priceRuleSchema = z.discriminatedUnion("type", [
  z.object({type: z.literal("none")}),
  z
    .object({type: z.literal("percent"), direction: directionSchema, value: twoDecimals})
    .refine((rule) => rule.value <= MAX_PERCENT[rule.direction], {path: ["value"], message: "Yüzde izin verilen aralıkta değil"}),
  z.object({
    type: z.literal("amount"),
    direction: directionSchema,
    /** Para birimi başına tutar; yazılmayan para birimi liste fiyatıyla gider */
    amounts: z
      .object({TRY: amount, USD: amount, EUR: amount})
      .refine((amounts) => Object.values(amounts).some((value) => value !== undefined), "En az bir tutar girilmelidir"),
  }),
]);

export type PriceRule = z.infer<typeof priceRuleSchema>;

/**
 * pending: perdeci henüz yanıtlamadı (reddettiyse de böyle kalır, bkz. `dealerRejectedAt`)
 * awaiting_approval: perdeci kabul etti, tedarikçi onaylayacak
 * active: bağlı; katalog değişiklikleri gider
 * ended / rejected / cancelled: kapalı
 */
export type SupplierLinkStatus = "pending" | "awaiting_approval" | "active" | "ended" | "rejected" | "cancelled";

/** Tedarikçi firmanın kataloğu ile perdeci firma arasındaki bağlantı (fiperde_core.supplier_links) */
export interface SupplierLink {
  _id?: ObjectId;
  /** Tedarikçinin kataloğu: `vendors_global.vendors` kimliği */
  vendorId: string;
  supplierCompanyId: string;
  /** Kabul edilince dolar */
  dealerCompanyId?: string;
  invitedPhone: string;
  /** Tedarikçinin perdeciye verdiği ad */
  dealerLabel: string;
  status: SupplierLinkStatus;
  rule: PriceRule;
  /** Tedarikçinin kendi firmasındaki liste fiyatlı kopya; listelerde görünmez */
  own?: boolean;
  /** Perdeci reddetti: kart kalkar, tedarikçi "Reddedildi" görür */
  dealerRejectedAt?: Timestamp;
  /** İlk aktarımda aynı adlı kayıtla birleştirilecek; aktarım bitince silinir */
  merge?: boolean;
  /** Açık bağlantılarda tekillik anahtarları; kapanınca silinir (unique index) */
  openPhoneKey?: string;
  openDealerKey?: string;
  /** Aktarım isteği sayacı: aktarım sürerken gelen yeni değişiklik kaybolmasın */
  syncRev?: number;
  syncStatus?: "pending" | "ok" | "failed";
  createdAt: Timestamp;
  updatedAt?: Timestamp;
}

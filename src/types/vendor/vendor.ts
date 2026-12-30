import { z } from 'zod';
import { normalizePhoneNumber, phoneNumberSchema } from '@/types/phone_number';
import { isEmpty } from 'es-toolkit/compat';
import { timestampSchema } from '@/types/timestamp';
import { ObjectId } from 'mongodb';

// Base object schema without refinements
export const vendorBaseSchema = z.object({
  _id: z.custom<ObjectId>().optional(),
  name: z.string().min(2, 'Min 2 Karakter').max(100),
  phone: phoneNumberSchema.optional(),
  city: z.string().min(2, 'Şehir seçilmelidir').max(100).optional(),
  district: z.string().min(2, 'İlçe seçilmelidir').optional(),
  address: z
    .string()
    .min(2, 'En az 2 karakter gereklidir')
    .max(1000, 'Max 1000 karakter')
    .optional(),
  /** Serbest açıklama: ek telefonlar, e-posta, web, ürün grubu, kaynak vb. */
  description: z.string().max(2000, 'Max 2000 karakter').optional(),
  /** Firma tedarikçisinde: KDV oranı (%) kendi KDV'si olmayan ürünlerine geçer. Master senkronu dokunmaz. */
  vatRate: z.number().min(0).max(100).optional(),
  createdAt: timestampSchema,
  /** Firma kopyasında: kopyalandığı master (global) tedarikçinin id'si. Master güncellenince bu kopya da güncellenir. */
  sourceVendorId: z.string().optional(),
  /** Master tedarikçide: kopyalandığı firmalar. Tanımsızsa eski kopyalar henüz adla eşleştirilmemiştir. */
  copiedToCompanyIds: z.array(z.string()).optional(),
  /** Master tedarikçide: kataloğu yöneten tedarikçi firma. Yoksa yönetim paneli yönetir. Firmalara `supplier_links` ile gider. */
  ownerCompanyId: z.string().optional(),
  /**
   * Firma kopyasında, tedarikçi firmanın kataloğundan geliyorsa: active → fiyatları tedarikçi günceller, alanlar kilitli;
   * own → tedarikçinin kendi firmasındaki kopya (kilitli); ended → bağlantı bitti, kayıt firmanındır.
   */
  supplierLink: z.enum(["active", "own", "ended"]).optional(),
});

// Full schema with refinements
export const vendorSchema = vendorBaseSchema.superRefine((data, ctx) => {
  if (data.city && isEmpty(data.district)) {
    ctx.addIssue({
      code: 'custom',
      message: 'İlçe, şehir seçildiğinde zorunludur',
      path: ['district']
    });
  }
});

export type Vendor = z.infer<typeof vendorSchema>;

/** Tedarikçinin perdecilere görünen adı; boşsa gönderilmemiş sayılır ve firma adı kullanılır */
export const catalogNameInputSchema = z.preprocess(
  (value) => (typeof value === "string" && !value.trim() ? undefined : value),
  z.string().trim().min(2).max(100).optional()
);

/** Bilgilerini ve fiyatlarını tedarikçi firmanın güncellediği kopya: firma ortak alanları değiştiremez */
export const isSupplierManaged = (vendor: Pick<Vendor, "supplierLink"> | null | undefined): boolean =>
  vendor?.supplierLink === "active" || vendor?.supplierLink === "own";

/** Perdecinin bağlı olduğu tedarikçi: kaydı tamamen salt okunurdur (KDV dahil), belgesi olmaz */
export const isLinkedSupplier = (vendor: Pick<Vendor, "supplierLink"> | null | undefined): boolean =>
  vendor?.supplierLink === "active";

const emptyToUndefined = (val: string | undefined) => (val && val.trim() !== "" ? val : undefined);

/**
 * Tedarikçi oluşturma/güncelleme girdisi (firma `/vendors` ve yönetim `/management/vendors` aynı kuralı kullanır).
 * Boş alanlar `undefined` olur; telefon doluysa geçerli bir numara olmalı, E.164 ("+905321234567") saklanır.
 */
export const vendorInputSchema = z.object({
  name: z.string().trim().min(2, "Min 2 Karakter").max(100),
  phone: z
    .string()
    .optional()
    .transform(emptyToUndefined)
    .pipe(phoneNumberSchema.optional())
    .transform((val) => (val ? (normalizePhoneNumber(val) ?? val) : undefined)),
  city: z.string().max(100).optional().transform(emptyToUndefined),
  district: z.string().max(100).optional().transform(emptyToUndefined),
  address: z.string().max(1000).optional().transform(emptyToUndefined),
  description: z.string().max(2000).optional().transform(emptyToUndefined),
});

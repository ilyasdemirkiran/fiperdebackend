import {z} from "zod";
import {timestampSchema} from "@/types/timestamp";
import {ObjectId} from "mongodb";

/** Kullanıcının yazdığı firma adı (kayıt, firma kurma, ad değiştirme); baştaki ve sondaki boşluk sayılmaz */
export const companyNameInputSchema = z
  .string()
  .trim()
  .min(2, "Şirket adı en az 2 karakter olmalıdır")
  .max(120, "Şirket adı en fazla 120 karakter olabilir");

export const companySchema = z.object({
  _id: z.custom<ObjectId>(),
  name: z.string().min(2, "En az 2 karakter gereklidir."),
  registrationAgreement: z.boolean(),
  userIds: z.array(z.string()),
  creatorUserId: z.string(),
  createdAt: timestampSchema,
  isDemo: z.boolean().default(false),
  logoOriginalFileId: z.custom<ObjectId>().nullable().optional(),
  logoMiniFileId: z.custom<ObjectId>().nullable().optional(),
  /** Tedarikçi/ürün kataloğu her değiştiğinde artar (ms); uygulama heartbeat'te görüp listeleri yeniler */
  catalogVersion: z.number().optional(),
  /** İç/test hesabı: yönetim paneli istatistiklerine katılmaz */
  excludedFromStatistics: z.boolean().optional(),
  /** Firmanın varsayılan KDV'si (%): teklife eklenen ürünün ve tedarikçisinin KDV'si yoksa, manuel üründe KDV seçilmediyse */
  defaultVatRate: z.number().min(0).max(100).optional(),
  /** Tedarikçi firma: kataloğunu yönetir, bağlandığı perdecilere özel fiyatla sunar. Kayıtta seçilir; sonra yalnızca yönetim panelinden değişir. */
  isSupplier: z.boolean().optional(),
  /** Tedarikçi firmada satış ekranları gizlidir ("Sadece katalog"); yoksa bütün ekranlar görünür */
  catalogOnly: z.boolean().optional(),
  /** Kayıtta kopyalanan örnek kayıtlar firma tarafından silindi (bir kez yapılır) */
  demoDataDeletedAt: timestampSchema.optional(),
});

export type Company = z.infer<typeof companySchema>;
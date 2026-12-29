import {z} from "zod";
import {currencySchema} from "@/types/currency";
import {timestampSchema} from "@/types/timestamp";
import {vendorSchema} from "@/types/vendor/vendor";
import {ObjectId} from "mongodb";

export const productSchema = z.object({
  _id: z.custom<ObjectId>().optional(),
  name: z.string().min(2, "En az 2 karakter gereklidir.").max(100),
  /** Ürün kodu; isteğe bağlı (kodsuz ürün alanı hiç taşımaz) */
  code: z.string().max(100, "Max 100 karakter").optional(),
  price: z.coerce.number<number>("Fiyat girmeniz gerekiyor.").positive({error: "Positive olmak zorunda"}),
  currency: currencySchema,
  /** Firmanın elle girdiği satış fiyatı (KDV hariç, `currency` ile). Yoksa satış fiyatı `price` × tedarikçinin fiyat oranıdır. Master senkronu dokunmaz. */
  salePrice: z.number().positive().optional(),
  /** Ürünün KDV oranı (%). Yoksa tedarikçinin KDV'si; teklife eklenen satıra kopyalanır. Master senkronu dokunmaz. */
  vatRate: z.number().min(0).max(100).optional(),
  vendorId: z.custom<ObjectId>().optional(),
  vendor: vendorSchema.optional(),
  vendorName: z.string().optional(),
  description: z.string().min(2, "Min 2 karakter").max(1000, "Max 1000 karakter").optional(),
  /** Ürün grubu: hazır grubun anahtarı ("tul") ya da firmanın grubunun id'si. Firmaya özeldir, master senkronu dokunmaz; bağlı tedarikçinin ürününde tedarikçiden gelir. */
  categoryId: z.string().optional(),
  /** Computed response field: price * (1 + rate/100). Not stored in DB. */
  priceWithRate: z.number().optional(),
  /** Firma kopyasında: kopyalandığı master ürünün id'si. */
  sourceProductId: z.string().optional(),
  /** Hesaplanan yanıt alanı: ürünü tedarikçi firma güncelliyor, firma ortak alanları değiştiremez. Saklanmaz. */
  locked: z.boolean().optional(),
  /** Hesaplanan yanıt alanı (ürün detayı): karekodda yazan kalıcı kimlik. Fiyat, ad, kod değişince değişmez. */
  qrId: z.string().optional(),
  /** Hesaplanan yanıt alanı (ürün detayı): fotoğraf kimlikleri, eklenme sırasıyla */
  photos: z.array(z.string()).optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema.optional(),
});

export type Product = z.infer<typeof productSchema>;
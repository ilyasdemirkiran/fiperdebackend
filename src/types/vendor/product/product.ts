import {z} from "zod";
import {currencySchema} from "@/types/currency";
import {timestampSchema} from "@/types/timestamp";
import {vendorSchema} from "@/types/vendor/vendor";
import {ObjectId} from "mongodb";

export const productSchema = z.object({
  _id: z.custom<ObjectId>().optional(),
  name: z.string().min(2, "En az 2 karakter gereklidir.").max(100),
  code: z.string().min(2, "En az 2 karakter gereklidir.").max(100, "Max 100 karakter"),
  price: z.coerce.number<number>("Fiyat girmeniz gerekiyor.").positive({error: "Positive olmak zorunda"}),
  currency: currencySchema,
  vendorId: z.custom<ObjectId>().optional(),
  vendor: vendorSchema.optional(),
  vendorName: z.string().optional(),
  description: z.string().min(2, "Min 2 karakter").max(1000, "Max 1000 karakter").optional(),
  /** Ürün grubu: hazır grubun anahtarı ("tul") ya da firmanın grubunun id'si. Firmaya özeldir, master senkronu dokunmaz. */
  categoryId: z.string().optional(),
  /** Computed response field: price * (1 + rate/100). Not stored in DB. */
  priceWithRate: z.number().optional(),
  /** Firma kopyasında: kopyalandığı master ürünün id'si. */
  sourceProductId: z.string().optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema.optional(),
});

export type Product = z.infer<typeof productSchema>;
import { z } from "zod";

/**
 * Ürün grubu (arayüzde "Ürün Grupları"). Kodda "category": `ProductGroup` adı istemcide
 * tedarikçiye göre gruplama için kullanılıyor.
 */

/** Fiyatın birimi; teklif satırındaki ölçü birimleriyle aynı (`quoteItemMeasureSchema`) + adet */
export const categoryUnitSchema = z.enum(["pleat", "m2", "piece"]);
export type CategoryUnit = z.infer<typeof categoryUnitSchema>;

/** Pile sıklığı: teklif satırıyla aynı sınır. 1 = pilesiz düz metre (korniş) */
export const categoryPleatSchema = z.number().min(1).max(10);

/** En az faturalanan en / boy, cm; teklif satırındaki ölçüyle aynı üst sınır */
export const categoryMinSideSchema = z.number().positive("Minimum ölçü 0'dan büyük olmalı").max(10_000, "Minimum ölçü en fazla 10.000 cm olabilir");
/** En az faturalanan alan, m² (perde başına) */
export const categoryMinAreaSchema = z.number().positive("Minimum alan 0'dan büyük olmalı").max(10_000, "Minimum alan en fazla 10.000 m² olabilir");

export type ProductCategory = {
  /** Hazır grupta sabit anahtar ("tul"), firmanın grubunda ObjectId hex */
  id: string;
  name: string;
  /** Uygulamayla gelen grup: adı değişmez (istemci çevirir) ve silinmez, gizlenebilir */
  system: boolean;
  unit: CategoryUnit;
  /** Yalnızca `unit: "pleat"`: teklifte önerilen pile sıklığı */
  pleat?: number;
  /** Yalnızca `unit: "m2"`: en az faturalanan en / boy (cm); yoksa o kenarda minimum uygulanmaz */
  minWidth?: number;
  minHeight?: number;
  /** Yalnızca `unit: "m2"`: en az faturalanan alan (m², perde başına); kenarlar tamamlandıktan sonra uygulanır */
  minArea?: number;
  hidden: boolean;
};

/** `product_categories` kaydı: firmanın kendi grubu ya da hazır grubun firmaya özel ayarı */
export type ProductCategoryDb = {
  _id: string;
  /** Yalnızca firmanın kendi grubunda */
  name?: string;
  unit?: CategoryUnit;
  pleat?: number;
  /** null: firma hazır grubun minimumunu kaldırdı (alan yoksa hazır değer geçerli) */
  minWidth?: number | null;
  minHeight?: number | null;
  minArea?: number | null;
  hidden?: boolean;
};

/**
 * Perdecilerin sattığı hazır gruplar ve satış birimleri (Aralık 2026 araştırması):
 * - m²: stor, zebra, dikey/Japon, jaluzi, plise (perdesepeti.com.tr, perde.com, perdengelsin.com)
 * - pileli metre: tül; pile 1:2 seyrek, 1:2,5 normal, 1:3 sık (perde.com)
 * - düz metre: korniş / rustik (perde.com, TL/m)
 * - minimum ölçü: stor, zebra, dikey/Japon 100 × 200 cm, kısa kenar ayrı yükseltilir (perdengelsin.com, perde.com,
 *   perdesepeti.com.tr). Jaluzi ve plisede kenar değil, toplam alan en az 1 m² sayılır (perdengelsin.com, perdesepeti.com.tr)
 * Kaynaklarda birimi açıkça yazmayanlar (güneşlik, katlamalı, ip perde, motor, aksesuar, montaj) yaygın
 * uygulamaya göre seçildi; firma her grubun birimini değiştirebilir.
 *
 * Anahtarlar ürünlerde saklanır: değiştirme. Yeni grup eklenince istemcide `product_categories` çevirisi de eklenir.
 */
export const SYSTEM_CATEGORIES: readonly Omit<ProductCategory, "system" | "hidden">[] = [
  { id: "tul", name: "Tül", unit: "pleat", pleat: 2.5 },
  { id: "fon", name: "Fon", unit: "pleat", pleat: 2 },
  { id: "guneslik", name: "Güneşlik", unit: "pleat", pleat: 2 },
  { id: "stor", name: "Stor", unit: "m2", minWidth: 100, minHeight: 200 },
  { id: "zebra", name: "Zebra", unit: "m2", minWidth: 100, minHeight: 200 },
  { id: "plise", name: "Plise", unit: "m2", minArea: 1 },
  { id: "jaluzi", name: "Jaluzi", unit: "m2", minArea: 1 },
  { id: "dikey", name: "Dikey / Japon Panel", unit: "m2", minWidth: 100, minHeight: 200 },
  { id: "katlamali", name: "Katlamalı (Roman)", unit: "m2" },
  { id: "ip", name: "İp Perde", unit: "piece" },
  { id: "kornis", name: "Korniş / Rustik", unit: "pleat", pleat: 1 },
  { id: "motor", name: "Motor / Kumanda", unit: "piece" },
  { id: "aksesuar", name: "Aksesuar", unit: "piece" },
  { id: "montaj", name: "Montaj / Dikim", unit: "piece" },
];

export const isSystemCategoryId = (id: string) => SYSTEM_CATEGORIES.some((category) => category.id === id);

/** Tedarikçinin kataloğunda yalnızca hazır grup seçilir: firmanın kendi grubu perdecilerde yoktur */
const systemCategoryIdSchema = z.string().refine(isSystemCategoryId, "Geçersiz ürün grubu");
/** null / boş: grupsuz; alan yoksa değişmez (grubu bilmeyen eski uygulama) */
export const catalogCategorySchema = z.union([z.literal(""), systemCategoryIdSchema]).nullish();

const nameSchema = z.string().trim().min(2, "Grup adı en az 2 karakter olmalı").max(50, "Grup adı en fazla 50 karakter olabilir");

export const createProductCategorySchema = z.object({
  name: nameSchema,
  unit: categoryUnitSchema,
  pleat: categoryPleatSchema.optional(),
  minWidth: categoryMinSideSchema.nullish(),
  minHeight: categoryMinSideSchema.nullish(),
  minArea: categoryMinAreaSchema.nullish(),
});
export type CreateProductCategoryInput = z.infer<typeof createProductCategorySchema>;

export const updateProductCategorySchema = z.object({
  name: nameSchema.optional(),
  unit: categoryUnitSchema.optional(),
  pleat: categoryPleatSchema.optional(),
  minWidth: categoryMinSideSchema.nullable().optional(), // null: minimumu kaldır
  minHeight: categoryMinSideSchema.nullable().optional(),
  minArea: categoryMinAreaSchema.nullable().optional(),
  hidden: z.boolean().optional(),
});
export type UpdateProductCategoryInput = z.infer<typeof updateProductCategorySchema>;

const objectIdSchema = z.string().regex(/^[0-9a-f]{24}$/i, "Geçersiz ürün");

/** Toplu gruplama: her satır bir gruba (null: gruptan çıkar) girecek ürünler */
export const assignProductCategoriesSchema = z.object({
  assignments: z
    .array(
      z.object({
        categoryId: z.string().min(1).max(50).nullable(),
        productIds: z.array(objectIdSchema).min(1).max(50_000),
      })
    )
    .min(1)
    .max(200),
});
export type ProductCategoryAssignment = z.infer<typeof assignProductCategoriesSchema>["assignments"][number];

/** Tedarikçinin kataloğunda toplu gruplama */
export const assignCatalogCategoriesSchema = assignProductCategoriesSchema.refine(
  ({ assignments }) => assignments.every(({ categoryId }) => categoryId === null || isSystemCategoryId(categoryId)),
  "Geçersiz ürün grubu"
);

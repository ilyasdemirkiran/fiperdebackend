import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { etag, RETAINED_304_HEADERS } from "hono/etag";
import { type Env } from "@/types/hono";
import { ProductService } from "@/services/product.service";
import { successResponse } from "@/utils/response";
import {authMiddleware, requireCompany} from "@/middleware/auth";
import { z } from "zod";
import { currencySchema } from "@/types/currency";
import { vatRateSchema } from "@/types/vat_rate";
import { isEmpty } from "es-toolkit/compat";

export const productRoutes = new Hono<Env>();

let service: ProductService | null = null;

function getService(): ProductService {
  if (!service) {
    service = new ProductService();
  }
  return service;
}

// Apply auth middleware
productRoutes.use("*", authMiddleware, requireCompany);

// Input schemas
export const createProductSchema = z.object({
  name: z.string().trim().min(2, "En az 2 karakter gereklidir.").max(100),
  /** Ürün kodu, isteğe bağlı. Boş / null → null: oluştururken kodsuz, güncellerken kodu siler; alan yoksa kod değişmez */
  code: z
    .string()
    .trim()
    .max(100, "Ürün kodu en fazla 100 karakter olabilir")
    .nullish()
    .transform((val) => (val === undefined ? undefined : val || null)),
  /** Alış fiyatı (KDV hariç) */
  price: z.coerce.number().positive("Pozitif bir fiyat girilmelidir"),
  currency: currencySchema,
  /** Satış fiyatı (KDV hariç, aynı para biriminde); null: tedarikçinin fiyat oranıyla hesaplanır */
  salePrice: z.number().positive("Pozitif bir fiyat girilmelidir").nullish(),
  /** null: tedarikçinin KDV'si geçer */
  vatRate: vatRateSchema.nullish(),
  vendorId: z
    .string()
    .nullish()
    .transform((val) => val?.trim() || undefined),
  description: z
    .string()
    .max(1000)
    .nullish()
    .transform((val) => val?.trim() || undefined),
  /** Ürün grubu; null / boş: grupsuz */
  categoryId: z.string().max(50).nullish(),
});

/** Güncellemede boş / null tedarikçi ve açıklama üründen silinir; gönderilmeyen alan değişmez */
export const updateProductSchema = createProductSchema
  .extend({
    vendorId: z.string().trim().nullable().transform((val) => val || null),
    description: z.string().trim().max(1000).nullable().transform((val) => val || null),
  })
  .partial();

/**
 * Büyük ürün listeleri için koşullu GET: içerik değişmediyse gövdesiz 304 döner, tarayıcı/WebView önbelleğindeki
 * kopyayı kullanır (axios'a 200 olarak görünür). `no-cache` → kopya her seferinde sunucuya sorulmadan kullanılmaz;
 * ETag gövdenin özeti olduğundan başka firma/kullanıcı aynı adresi isteyince yanlış veri dönmez.
 * CORS başlığı 304'te de kalsın (nginx gzip ETag'i W/ yapar; Hono zayıf karşılaştırır).
 */
const listCache = [
  etag({ retainedHeaders: [...RETAINED_304_HEADERS, "access-control-allow-origin"] }),
  createMiddleware<Env>(async (c, next) => {
    await next();
    if (c.res.ok) c.header("Cache-Control", "private, no-cache");
  }),
] as const;

productRoutes.get("/list/all", ...listCache, async (c) => {
  const user = c.get("user");
  if (isEmpty(user.companyId)) {
    return c.json(successResponse([]));
  }

  const products = await getService().listAllProductsForCompany(user.companyId!);

  return c.json(successResponse(products));
});

// GET /api/products - List products for user's company (from company DB, with vendor & priceWithRate)
productRoutes.get("/", async (c) => {
  const user = c.get("user");

  const products = await getService().listProductsForCompany(user.companyId!);

  return c.json(successResponse(products));
});

// GET /api/products/vendor/:vendorId - Bir tedarikçinin ürünleri (liste alanları + priceWithRate)
productRoutes.get("/vendor/:vendorId", ...listCache, async (c) => {
  const user = c.get("user");
  const vendorId = c.req.param("vendorId");

  const products = await getService().listProductsByVendor(user.companyId!, vendorId);

  return c.json(successResponse(products));
});

// GET /api/products/:id - Get product detail (with vendor & priceWithRate)
productRoutes.get("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");

  const product = await getService().getProduct(user.companyId!, id);

  return c.json(successResponse(product));
});

// POST /api/products - Create product in company database
productRoutes.post("/", async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const input = createProductSchema.parse(body);

  const product = await getService().createProduct(user.companyId!, input);

  return c.json(successResponse(product), 201);
});

// PUT /api/products/:id - Update product in company database
productRoutes.put("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const input = updateProductSchema.parse(body);

  const product = await getService().updateProduct(user.companyId!, id, input);

  return c.json(successResponse(product));
});

// DELETE /api/products/:id - Delete product from company database
productRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");

  await getService().deleteProduct(user.companyId!, id);

  return c.json(successResponse({ message: "Product deleted successfully" }));
});

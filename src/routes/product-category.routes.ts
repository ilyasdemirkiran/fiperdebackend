import { Hono } from "hono";
import type { Env } from "@/types/hono";
import { authMiddleware, requireCompany } from "@/middleware/auth";
import { ProductCategoryService } from "@/services/product-category.service";
import {
  assignProductCategoriesSchema,
  createProductCategorySchema,
  updateProductCategorySchema,
} from "@/types/vendor/product/product_category";
import { successResponse } from "@/utils/response";

export const productCategoryRoutes = new Hono<Env>();

let service: ProductCategoryService | null = null;
const getService = () => (service ??= new ProductCategoryService());

productCategoryRoutes.use("*", authMiddleware, requireCompany);

// GET /api/product-categories - Hazır gruplar + firmanın grupları (gizliler dahil)
productCategoryRoutes.get("/", async (c) => {
  return c.json(successResponse(await getService().list(c.get("user").companyId!)));
});

// POST /api/product-categories - Firmaya özel grup
productCategoryRoutes.post("/", async (c) => {
  const input = createProductCategorySchema.parse(await c.req.json());
  return c.json(successResponse(await getService().create(c.get("user").companyId!, input)), 201);
});

// POST /api/product-categories/assign - Ürünleri topluca gruba al / gruptan çıkar
productCategoryRoutes.post("/assign", async (c) => {
  const { assignments } = assignProductCategoriesSchema.parse(await c.req.json());
  const updated = await getService().assign(c.get("user").companyId!, assignments);
  return c.json(successResponse({ updated }));
});

// PUT /api/product-categories/:id - Birim, pile, gizli; firmanın grubunda ad
productCategoryRoutes.put("/:id", async (c) => {
  const input = updateProductCategorySchema.parse(await c.req.json());
  return c.json(successResponse(await getService().update(c.get("user").companyId!, c.req.param("id"), input)));
});

// DELETE /api/product-categories/:id - Firmanın grubu; ürünleri grupsuz kalır
productCategoryRoutes.delete("/:id", async (c) => {
  await getService().delete(c.get("user").companyId!, c.req.param("id"));
  return c.json(successResponse({ message: "Product group deleted successfully" }));
});

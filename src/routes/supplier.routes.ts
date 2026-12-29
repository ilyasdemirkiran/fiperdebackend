import {Hono} from "hono";
import {createMiddleware} from "hono/factory";
import {z} from "zod";
import {authMiddleware, requireCompany} from "@/middleware/auth";
import {createProductSchema} from "@/routes/product.routes";
import {MAX_LIST_PRICE, SupplierService} from "@/services/supplier.service";
import {photoResponse, photoSize} from "@/routes/product-photo";
import {phoneNumberSchema} from "@/types/phone_number";
import {priceRuleSchema} from "@/types/supplier/supplier_link";
import type {FIUser} from "@/types/user/fi_user";
import {assignCatalogCategoriesSchema, catalogCategorySchema} from "@/types/vendor/product/product_category";
import {vendorInputSchema, type Vendor} from "@/types/vendor/vendor";
import {successResponse} from "@/utils/response";
import {toResponse} from "@/utils/response-transformer";

type SupplierEnv = {Variables: {user: FIUser; catalog: Vendor}};

const service = new SupplierService();

/** Tedarikçi firmanın kendi kataloğu ve perdecileri (yalnızca tedarikçi firmanın yöneticisi) */
export const supplierRoutes = new Hono<SupplierEnv>();

supplierRoutes.use(
  "*",
  authMiddleware,
  requireCompany,
  createMiddleware<SupplierEnv>(async (c, next) => {
    c.set("catalog", await service.requireCatalog(c.get("user")));
    await next();
  })
);

/** Liste fiyatı kuruşa yuvarlanır; bir kuruşun altı reddedilir */
const catalogProductSchema = createProductSchema
  .pick({name: true, code: true, currency: true, description: true})
  .extend({
    categoryId: catalogCategorySchema,
    price: z.coerce.number().min(0.01).max(MAX_LIST_PRICE).transform((price) => Math.round(price * 100) / 100),
  });

const bulkSchema = z.object({products: z.array(catalogProductSchema).min(1).max(2000)});

/** Toplu indirim / zam: ürünler ekranda görülen fiyatlarıyla gelir (bkz. `adjustPrices`) */
const adjustPricesSchema = z.object({
  products: z.array(z.object({_id: z.string().regex(/^[0-9a-f]{24}$/i), price: z.number().positive()})).min(1).max(50_000),
  rule: priceRuleSchema.refine((rule) => rule.type !== "none", "İndirim ya da zam seçilmeli"),
});

const inviteSchema = z.object({
  phone: phoneNumberSchema,
  label: z.string().trim().min(2).max(100),
  rule: priceRuleSchema,
});

supplierRoutes.get("/catalog", async (c) => c.json(successResponse(await service.getCatalog(c.get("catalog")))));

supplierRoutes.put("/catalog", async (c) => {
  await service.updateInfo(c.get("catalog"), vendorInputSchema.parse(await c.req.json()));
  return c.json(successResponse({}));
});

supplierRoutes.post("/products", async (c) => {
  await service.addProducts(c.get("catalog"), [catalogProductSchema.parse(await c.req.json())]);
  return c.json(successResponse({}), 201);
});

supplierRoutes.post("/products/bulk", async (c) => {
  const {products} = bulkSchema.parse(await c.req.json());
  return c.json(successResponse({productCount: await service.addProducts(c.get("catalog"), products)}), 201);
});

supplierRoutes.post("/products/group", async (c) => {
  const {assignments} = assignCatalogCategoriesSchema.parse(await c.req.json());
  return c.json(successResponse({updated: await service.assignCategories(c.get("catalog"), assignments)}));
});

supplierRoutes.post("/products/adjust-prices", async (c) => {
  const {products, rule} = adjustPricesSchema.parse(await c.req.json());
  return c.json(successResponse({updated: await service.adjustPrices(c.get("catalog"), products, rule)}));
});

supplierRoutes.get("/products/:id", async (c) =>
  c.json(successResponse(toResponse(await service.getProductDetail(c.get("catalog"), c.req.param("id")))))
);

supplierRoutes.post("/products/:id/photos", async (c) => {
  const file = (await c.req.formData()).get("file");
  return c.json(successResponse({id: await service.addPhoto(c.get("catalog"), c.req.param("id"), file)}), 201);
});

supplierRoutes.get("/products/:id/photos/:photoId", async (c) =>
  photoResponse(await service.readPhoto(c.get("catalog"), c.req.param("id"), c.req.param("photoId"), photoSize(c.req.query("size"))))
);

supplierRoutes.delete("/products/:id/photos/:photoId", async (c) => {
  await service.deletePhoto(c.get("catalog"), c.req.param("id"), c.req.param("photoId"));
  return c.json(successResponse({}));
});

supplierRoutes.put("/products/:id", async (c) => {
  await service.updateProduct(c.get("catalog"), c.req.param("id"), catalogProductSchema.parse(await c.req.json()));
  return c.json(successResponse({}));
});

supplierRoutes.delete("/products/:id", async (c) => {
  await service.deleteProduct(c.get("catalog"), c.req.param("id"));
  return c.json(successResponse({}));
});

supplierRoutes.get("/dealers", async (c) => c.json(successResponse(await service.listDealers(c.get("catalog")))));

supplierRoutes.post("/dealers", async (c) => {
  const input = inviteSchema.parse(await c.req.json());
  return c.json(successResponse(await service.inviteDealer(c.get("catalog"), input)), 201);
});

supplierRoutes.put("/dealers/:id/rule", async (c) => {
  const {rule} = z.object({rule: priceRuleSchema}).parse(await c.req.json());
  await service.updateRule(c.get("catalog"), c.req.param("id"), rule);
  return c.json(successResponse({}));
});

const dealerActions = {
  approve: (vendor: Vendor, id: string) => service.approveDealer(vendor, id),
  reject: (vendor: Vendor, id: string) => service.rejectDealer(vendor, id),
  cancel: (vendor: Vendor, id: string) => service.cancelInvite(vendor, id),
  end: (vendor: Vendor, id: string) => service.endBySupplier(vendor, id),
  "retry-sync": (vendor: Vendor, id: string) => service.retrySync(vendor, id),
};

for (const [action, run] of Object.entries(dealerActions)) {
  supplierRoutes.post(`/dealers/:id/${action}`, async (c) => {
    await run(c.get("catalog"), c.req.param("id")!);
    return c.json(successResponse({}));
  });
}

/** Perdecinin aldığı tedarikçi davetleri. Firması olmayan kullanıcı da görür, kabul edemez. */
export const supplierInviteRoutes = new Hono<SupplierEnv>();

supplierInviteRoutes.use("*", authMiddleware);

supplierInviteRoutes.get("/", async (c) => c.json(successResponse(await service.listInvites(c.get("user")))));

supplierInviteRoutes.post("/:id/accept", async (c) => {
  const {sameName} = z.object({sameName: z.enum(["merge", "separate"]).optional()}).parse(await c.req.json().catch(() => ({})));
  await service.acceptInvite(c.get("user"), c.req.param("id"), sameName);
  return c.json(successResponse({}));
});

supplierInviteRoutes.post("/:id/reject", async (c) => {
  await service.rejectInvite(c.get("user"), c.req.param("id"));
  return c.json(successResponse({}));
});

supplierInviteRoutes.post("/:id/withdraw", async (c) => {
  await service.withdrawAcceptance(c.get("user"), c.req.param("id"));
  return c.json(successResponse({}));
});

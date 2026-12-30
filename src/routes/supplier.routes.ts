import {type Context, Hono} from "hono";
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

type SupplierEnv = {Variables: {user: FIUser; catalogs: Vendor[]}};

const service = new SupplierService();

/** Tedarikçi firmanın kendi katalogları ve perdecileri (yalnızca tedarikçi firmanın yöneticisi) */
export const supplierRoutes = new Hono<SupplierEnv>();

supplierRoutes.use(
  "*",
  authMiddleware,
  requireCompany,
  createMiddleware<SupplierEnv>(async (c, next) => {
    c.set("catalogs", await service.requireCatalogs(c.get("user")));
    await next();
  })
);

type SupplierContext = Context<SupplierEnv>;
/** `?catalog=<id>`; yoksa ilk katalog */
const pickedCatalog = (c: SupplierContext) => service.pickCatalog(c.get("catalogs"), c.req.query("catalog"));
const catalogOfProduct = (c: SupplierContext, productId = c.req.param("id")!) => service.catalogOfProduct(c.get("catalogs"), productId);
const catalogOfLink = (c: SupplierContext) => service.catalogOfLink(c.get("catalogs"), c.req.param("id")!);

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

/** Perdeciye açılacak kataloglar, her biri kendi farkıyla */
const catalogRulesSchema = z
  .array(z.object({catalogId: z.string(), rule: priceRuleSchema}))
  .min(1)
  .max(50)
  .refine((items) => new Set(items.map((item) => item.catalogId)).size === items.length, "Katalog bir kez seçilebilir");
const pickCatalogRules = (c: SupplierContext, items: z.infer<typeof catalogRulesSchema>) =>
  items.map(({catalogId, rule}) => ({vendor: service.pickCatalog(c.get("catalogs"), catalogId), rule}));

const inviteSchema = z.object({
  phone: phoneNumberSchema,
  label: z.string().trim().min(2).max(100),
  /** Katalog seçimini bilmeyen eski uygulama yalnızca `rule` gönderir: ilk kataloğa davet eder */
  rule: priceRuleSchema.optional(),
  catalogs: catalogRulesSchema.optional(),
}).refine((input) => input.rule || input.catalogs, "Fiyat farkı gerekli");

/** Perdecinin aynı adlı tedarikçisi varsa */
const sameNameSchema = z.enum(["merge", "separate"]).optional();

const newCatalogSchema = z.object({name: z.string().trim().min(2).max(100)});

supplierRoutes.post("/catalogs", async (c) => {
  const {name} = newCatalogSchema.parse(await c.req.json());
  return c.json(successResponse(await service.createCatalog(c.get("user"), name)), 201);
});

supplierRoutes.delete("/catalogs/:id", async (c) => {
  await service.deleteCatalog(c.get("user"), c.req.param("id"));
  return c.json(successResponse({}));
});

supplierRoutes.get("/catalog", async (c) => c.json(successResponse(await service.getCatalog(pickedCatalog(c), c.get("catalogs")))));

supplierRoutes.put("/catalog", async (c) => {
  await service.updateInfo(pickedCatalog(c), vendorInputSchema.parse(await c.req.json()), c.get("catalogs"));
  return c.json(successResponse({}));
});

supplierRoutes.post("/products", async (c) => {
  await service.addProducts(pickedCatalog(c), [catalogProductSchema.parse(await c.req.json())]);
  return c.json(successResponse({}), 201);
});

supplierRoutes.post("/products/bulk", async (c) => {
  const {products} = bulkSchema.parse(await c.req.json());
  return c.json(successResponse({productCount: await service.addProducts(pickedCatalog(c), products)}), 201);
});

supplierRoutes.post("/products/group", async (c) => {
  const {assignments} = assignCatalogCategoriesSchema.parse(await c.req.json());
  const catalog = await catalogOfProduct(c, assignments[0]?.productIds[0]);
  return c.json(successResponse({updated: await service.assignCategories(catalog, assignments)}));
});

supplierRoutes.post("/products/adjust-prices", async (c) => {
  const {products, rule} = adjustPricesSchema.parse(await c.req.json());
  const catalog = await catalogOfProduct(c, products[0]!._id);
  return c.json(successResponse({updated: await service.adjustPrices(catalog, products, rule)}));
});

supplierRoutes.get("/products/:id", async (c) =>
  c.json(successResponse(toResponse(await service.getProductDetail(await catalogOfProduct(c), c.req.param("id")))))
);

supplierRoutes.post("/products/:id/photos", async (c) => {
  const file = (await c.req.formData()).get("file");
  return c.json(successResponse({id: await service.addPhoto(await catalogOfProduct(c), c.req.param("id"), file)}), 201);
});

supplierRoutes.get("/products/:id/photos/:photoId", async (c) =>
  photoResponse(await service.readPhoto(await catalogOfProduct(c), c.req.param("id"), c.req.param("photoId"), photoSize(c.req.query("size"))))
);

supplierRoutes.delete("/products/:id/photos/:photoId", async (c) => {
  await service.deletePhoto(await catalogOfProduct(c), c.req.param("id"), c.req.param("photoId"));
  return c.json(successResponse({}));
});

supplierRoutes.put("/products/:id", async (c) => {
  await service.updateProduct(await catalogOfProduct(c), c.req.param("id"), catalogProductSchema.parse(await c.req.json()));
  return c.json(successResponse({}));
});

supplierRoutes.delete("/products/:id", async (c) => {
  await service.deleteProduct(await catalogOfProduct(c), c.req.param("id"));
  return c.json(successResponse({}));
});

supplierRoutes.get("/dealers", async (c) => c.json(successResponse(await service.listDealers(c.get("catalogs")))));

supplierRoutes.post("/dealers", async (c) => {
  const input = inviteSchema.parse(await c.req.json());
  const catalogs = input.catalogs
    ? pickCatalogRules(c, input.catalogs)
    : [{vendor: service.pickCatalog(c.get("catalogs")), rule: input.rule!}];
  return c.json(successResponse(await service.inviteDealer({phone: input.phone, label: input.label, catalogs})), 201);
});

supplierRoutes.put("/dealers/:id/rule", async (c) => {
  const {rule} = z.object({rule: priceRuleSchema}).parse(await c.req.json());
  await service.updateRule(await catalogOfLink(c), c.req.param("id"), rule);
  return c.json(successResponse({}));
});

supplierRoutes.post("/dealers/:id/approve", async (c) => {
  // Eski uygulama gövde göndermez; bozuk gövde ise seçimsiz sayılmaz
  const body = await c.req.text();
  const {catalogs} = z.object({catalogs: catalogRulesSchema.optional()}).parse(body ? JSON.parse(body) : {});
  await service.approveDealer(c.get("catalogs"), c.req.param("id"), catalogs && pickCatalogRules(c, catalogs));
  return c.json(successResponse({}));
});

/** Perdecinin gördüğü katalogları sonradan değiştirir; listede olmayan katalog kapanır */
supplierRoutes.put("/dealers/:id/catalogs", async (c) => {
  const {catalogs} = z.object({catalogs: catalogRulesSchema}).parse(await c.req.json());
  await service.setDealerCatalogs(c.get("catalogs"), c.req.param("id"), pickCatalogRules(c, catalogs));
  return c.json(successResponse({}));
});

const dealerActions = {
  reject: (vendor: Vendor, id: string) => service.rejectDealer(vendor, id),
  cancel: (vendor: Vendor, id: string) => service.cancelInvite(vendor, id),
  end: (vendor: Vendor, id: string) => service.endBySupplier(vendor, id),
  "retry-sync": (vendor: Vendor, id: string) => service.retrySync(vendor, id),
};

for (const [action, run] of Object.entries(dealerActions)) {
  supplierRoutes.post(`/dealers/:id/${action}`, async (c) => {
    await run(await catalogOfLink(c), c.req.param("id")!);
    return c.json(successResponse({}));
  });
}

supplierRoutes.get("/applications", async (c) => c.json(successResponse(await service.listApplications(c.get("catalogs")))));

supplierRoutes.post("/applications/:id/approve", async (c) => {
  const {catalogs} = z.object({catalogs: catalogRulesSchema}).parse(await c.req.json());
  await service.approveApplication(c.get("catalogs"), c.req.param("id"), pickCatalogRules(c, catalogs));
  return c.json(successResponse({}));
});

supplierRoutes.post("/applications/:id/reject", async (c) => {
  await service.rejectApplication(c.get("catalogs"), c.req.param("id"));
  return c.json(successResponse({}));
});

/** Perdecinin tedarikçilere başvuruları (firma yöneticisi) */
export const supplierApplicationRoutes = new Hono<SupplierEnv>();

supplierApplicationRoutes.use("*", authMiddleware);

supplierApplicationRoutes.get("/", async (c) => c.json(successResponse(toResponse(await service.listMyApplications(c.get("user"))))));

supplierApplicationRoutes.post("/", async (c) => {
  const input = z.object({phone: phoneNumberSchema, sameName: sameNameSchema}).parse(await c.req.json());
  return c.json(successResponse(toResponse(await service.applyToSupplier(c.get("user"), input))), 201);
});

supplierApplicationRoutes.post("/:id/cancel", async (c) => {
  await service.cancelApplication(c.get("user"), c.req.param("id"));
  return c.json(successResponse({}));
});

/** Perdecinin aldığı tedarikçi davetleri. Firması olmayan kullanıcı da görür, kabul edemez. */
export const supplierInviteRoutes = new Hono<SupplierEnv>();

supplierInviteRoutes.use("*", authMiddleware);

supplierInviteRoutes.get("/", async (c) => c.json(successResponse(await service.listInvites(c.get("user")))));

supplierInviteRoutes.post("/:id/accept", async (c) => {
  const {sameName} = z.object({sameName: sameNameSchema}).parse(await c.req.json().catch(() => ({})));
  return c.json(successResponse(await service.acceptInvite(c.get("user"), c.req.param("id"), sameName)));
});

supplierInviteRoutes.post("/:id/reject", async (c) => {
  await service.rejectInvite(c.get("user"), c.req.param("id"));
  return c.json(successResponse({}));
});

supplierInviteRoutes.post("/:id/withdraw", async (c) => {
  await service.withdrawAcceptance(c.get("user"), c.req.param("id"));
  return c.json(successResponse({}));
});

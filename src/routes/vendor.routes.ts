import { Hono } from "hono";
import type { Env } from "@/types/hono";
import { VendorService } from "@/services/vendor.service";
import { successResponse } from "@/utils/response";
import {authMiddleware, requireCompany} from "@/middleware/auth";
import { z } from "zod";
import { phoneNumberSchema } from "@/types/phone_number";
import { vatRateSchema } from "@/types/vat_rate";
import {fileResponseHeaders} from "@/utils/file-response";
import { createProductSchema } from "@/routes/product.routes";

export const vendorRoutes = new Hono<Env>();

let service: VendorService | null = null;

function getService(): VendorService {
  if (!service) {
    service = new VendorService();
  }
  return service;
}

// Apply auth middleware
vendorRoutes.use("*", authMiddleware, requireCompany);

// Input schemas
const createVendorSchema = z.object({
  name: z.string().min(2, "Min 2 Karakter").max(100),
  phone: z
    .string()
    .optional()
    .transform((val) => (val && val.trim() !== "" ? val : undefined))
    .pipe(phoneNumberSchema.optional()),
  city: z
    .string()
    .max(100)
    .optional()
    .transform((val) => (val && val.trim() !== "" ? val : undefined)),
  district: z
    .string()
    .optional()
    .transform((val) => (val && val.trim() !== "" ? val : undefined)),
  address: z
    .string()
    .max(1000)
    .optional()
    .transform((val) => (val && val.trim() !== "" ? val : undefined)),
  description: z
    .string()
    .max(2000)
    .optional()
    .transform((val) => (val && val.trim() !== "" ? val : undefined)),
  /** Kendi KDV'si olmayan ürünlerin KDV'si; null: kaldır, alan yoksa değişmez */
  vatRate: vatRateSchema.nullish(),
});

const updateVendorSchema = createVendorSchema.partial();

// Toplu girişte tedarikçi adresten/istekten belli: satırdaki vendorId kabul edilmez. Ürün grubu satır satır gelebilir
const bulkProductsSchema = z.array(createProductSchema.omit({ vendorId: true, salePrice: true, vatRate: true })).max(2000, "En fazla 2000 ürün");

const createVendorWithProductsSchema = createVendorSchema.extend({ products: bulkProductsSchema.default([]) });

const bulkCreateProductsSchema = z.object({ products: bulkProductsSchema.min(1, "En az 1 ürün gerekli") });

// GET /api/vendors - List all vendors in user's company database
vendorRoutes.get("/", async (c) => {
  const user = c.get("user");
  const vendors = await getService().listVendorsForCompany(user.companyId!);
  return c.json(successResponse(vendors));
});

// GET /api/vendors/:id - Get single vendor from company database
vendorRoutes.get("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const vendor = await getService().getVendor(user.companyId!, id);
  return c.json(successResponse(vendor));
});

// GET /api/vendors/:id/document - Get latest document for vendor (PDF or Excel)
vendorRoutes.get("/:id/document", async (c) => {
  const user = c.get("user");
  const vendorId = c.req.param("id");

  const result = await getService().getLatestDocument(user.companyId!, vendorId);

  if (!result) {
    return c.json(successResponse(null));
  }

  return new Response(result.buffer, {
    headers: {
      ...fileResponseHeaders(result.metadata.mimeType, result.metadata.filename, "attachment"),
      "Content-Length": result.metadata.size.toString(),
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
});

// GET /api/vendors/:id/document/metadata - Get latest document metadata only
vendorRoutes.get("/:id/document/metadata", async (c) => {
  const user = c.get("user");
  const vendorId = c.req.param("id");

  const metadata = await getService().getLatestDocumentMetadata(user.companyId!, vendorId);
  return c.json(successResponse(metadata));
});

// POST /api/vendors - Create vendor in company database
vendorRoutes.post("/", async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const input = createVendorSchema.parse(body);

  const vendor = await getService().createVendor(user.companyId!, input);

  return c.json(successResponse(vendor), 201);
});

// POST /api/vendors/with-products - Create vendor together with its products
vendorRoutes.post("/with-products", async (c) => {
  const user = c.get("user");
  const { products, ...vendorInput } = createVendorWithProductsSchema.parse(await c.req.json());

  const result = await getService().createVendorWithProducts(user.companyId!, vendorInput, products);

  return c.json(successResponse(result), 201);
});

// POST /api/vendors/:id/products/bulk - Add many products to an existing vendor
vendorRoutes.post("/:id/products/bulk", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const { products } = bulkCreateProductsSchema.parse(await c.req.json());

  const productCount = await getService().addProducts(user.companyId!, id, products);

  return c.json(successResponse({ productCount }), 201);
});

// PUT /api/vendors/:id - Update vendor in company database
vendorRoutes.put("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const input = updateVendorSchema.parse(body);

  const vendor = await getService().updateVendor(user.companyId!, id, input);

  return c.json(successResponse(vendor));
});

// DELETE /api/vendors/:id - Delete vendor from company database (cascade deletes in company DB)
vendorRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");

  await getService().deleteVendor(user.companyId!, id);

  return c.json(successResponse({ message: "Vendor deleted successfully" }));
});


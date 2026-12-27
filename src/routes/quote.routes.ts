import { Hono } from "hono";
import type { Env } from "@/types/hono";
import { QuoteService } from "@/services/quote.service";
import { successResponse } from "@/utils/response";
import {authMiddleware, requireCompany} from "@/middleware/auth";
import {serializeWrites} from "@/middleware/serialize-writes";
import {
  addCustomItemSchema,
  addItemsToRoomSchema,
  addRoomSchema,
  createQuoteSchema,
  type Quote,
  type QuoteItemLabel,
  type TCMBXmlResponse,
  updateDiscountSchema,
  updateItemDescriptionSchema,
  updateItemPublicNameSchema,
  updateItemVatSchema,
  updateQuoteConversionsSchema,
  updateQuoteCustomerSchema,
  updateQuoteItemSchema,
  updateRoomNameSchema
} from "@/types/quotes/quote";
import { currencyService } from "@/services/currency.service";
import z from "zod";

export const quoteRoutes = new Hono<Env>();

let service: QuoteService | null = null;

function getService(): QuoteService {
  if (!service) {
    service = new QuoteService();
  }
  return service;
}

// Apply auth middleware
quoteRoutes.use("*", authMiddleware, requireCompany);
// Aynı kayda eşzamanlı yazmalar birbirini silmesin
quoteRoutes.use("/:id/*", serializeWrites("quote", "id"));

// Çalışan başkasının teklifine bağlantıyla da ulaşamaz ("/labels", "/stats" gibi sabit yollar teklif kimliği değildir)
quoteRoutes.use("/:id/*", async (c, next) => {
  const user = c.get("user");
  await getService().ensureAccess(user.companyId!, c.req.param("id"), user._id!, user.role);
  await next();
});

// ─── Static routes (MUST come before /:id) ──────────────────────────────────

// POST /api/quotes - Create draft
quoteRoutes.post("/", async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const { currency, conversions } = createQuoteSchema.parse(body);

  const quote = await getService().createQuote(
    user.companyId!,
    user._id!,
    `${user.name} ${user.surname}`,
    currency,
    conversions
  );

  return c.json(successResponse<Quote>(quote), 201);
});

// GET /api/quotes - List quotes (role-based)
quoteRoutes.get("/", async (c) => {
  const user = c.get("user");
  const quotes = await getService().listQuotes(user.companyId!, user._id!, user.role);
  return c.json(successResponse<Quote[]>(quotes));
});

// GET /api/quotes/stats - Müşteri + durum başına teklif sayıları (müşteri listesi)
quoteRoutes.get("/stats", async (c) => {
  const user = c.get("user");
  const stats = await getService().quoteStatsByCustomer(user.companyId!, user._id!, user.role);
  return c.json(successResponse(stats));
});

// GET /api/quotes/currency/rates
quoteRoutes.get("/currency/rates", async (c) => {
  return c.json(successResponse<TCMBXmlResponse>(await currencyService.getCurrencyRates()));
});

// ─── Labels (static path, must come before /:id) ────────────────────────────

const createQuoteItemLabelSchema = z.object({
  name: z.string().trim().min(1, "Label name cannot be empty").max(100, "Label name is too long"),
});

const updateQuoteItemLabelSchema = z.object({
  name: z.string().trim().min(1, "Label name cannot be empty").max(100, "Label name is too long"),
});

// POST /api/quotes/labels - Create quote item label
quoteRoutes.post("/labels", async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const { name } = createQuoteItemLabelSchema.parse(body);

  const label = await getService().addQuoteItemLabel(user.companyId!, name);
  return c.json(successResponse<QuoteItemLabel>(label), 201);
});

// GET /api/quotes/labels - List quote item labels
quoteRoutes.get("/labels", async (c) => {
  const user = c.get("user");
  const labels = await getService().listQuoteItemLabels(user.companyId!);
  return c.json(successResponse<QuoteItemLabel[]>(labels));
});

// PATCH /api/quotes/labels/:id - Update quote item label
quoteRoutes.patch("/labels/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const { name } = updateQuoteItemLabelSchema.parse(body);

  const label = await getService().updateQuoteItemLabel(user.companyId!, id, name);
  return c.json(successResponse<QuoteItemLabel>(label));
});

// DELETE /api/quotes/labels/:id - Delete quote item label
quoteRoutes.delete("/labels/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");

  await getService().deleteQuoteItemLabel(user.companyId!, id);
  return c.json(successResponse<boolean>(true));
});

// ─── Parametric routes (/:id and below) ─────────────────────────────────────

// GET /api/quotes/:id - Get details
quoteRoutes.get("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const quote = await getService().getQuote(user.companyId!, id);
  return c.json(successResponse<Quote>(quote));
});

// PATCH /api/quotes/:id/customer - Set customer
quoteRoutes.patch("/:id/customer", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const input = updateQuoteCustomerSchema.parse(body);

  const quote = await getService().updateQuoteCustomer(user.companyId!, id, input);
  return c.json(successResponse<Quote>(quote));
});

// PATCH /api/quotes/:id/currency - Set currency
quoteRoutes.patch("/:id/currency", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const { currency } = createQuoteSchema.parse(body);

  const quote = await getService().updateQuoteCurrency(user.companyId!, id, currency);
  return c.json(successResponse<Quote>(quote));
});

// PATCH /api/quotes/:id/conversions - Set conversions
quoteRoutes.patch("/:id/conversions", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const conversions = updateQuoteConversionsSchema.parse(body);

  const quote = await getService().updateQuoteConversions(user.companyId!, id, conversions);
  return c.json(successResponse<Quote>(quote));
});

// PATCH /api/quotes/:id/discount - Sepet indirimi (yüzde ya da tutar)
quoteRoutes.patch("/:id/discount", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const input = updateDiscountSchema.parse(body);

  const quote = await getService().updateDiscount(user.companyId!, id, input);
  return c.json(successResponse<Quote>(quote));
});

// POST /api/quotes/:id/rooms - Add room
quoteRoutes.post("/:id/rooms", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  const { name } = addRoomSchema.parse(body);

  const quote = await getService().addRoom(user.companyId!, id, name);
  return c.json(successResponse<Quote>(quote), 201);
});

// PATCH /api/quotes/:id/rooms/:roomId - Update room name
quoteRoutes.patch("/:id/rooms/:roomId", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const body = await c.req.json();
  const { name } = updateRoomNameSchema.parse(body);

  const quote = await getService().updateRoomName(user.companyId!, id, roomId, name);
  return c.json(successResponse<Quote>(quote));
});

// DELETE /api/quotes/:id/rooms/:roomId - Delete room (and all its items)
quoteRoutes.delete("/:id/rooms/:roomId", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");

  const quote = await getService().deleteRoom(user.companyId!, id, roomId);
  return c.json(successResponse<Quote>(quote));
});

// POST /api/quotes/:id/rooms/:roomId/items - Add items to room
quoteRoutes.post("/:id/rooms/:roomId/items", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const body = await c.req.json();
  const { items } = addItemsToRoomSchema.parse(body);

  const quote = await getService().addItemsToRoom(user.companyId!, id, roomId, items);
  return c.json(successResponse<Quote>(quote), 201);
});

// POST /api/quotes/:id/rooms/:roomId/custom-items - Add custom item to room (no productId)
quoteRoutes.post("/:id/rooms/:roomId/custom-items", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const body = await c.req.json();
  const input = addCustomItemSchema.parse(body);

  const quote = await getService().addCustomItemToRoom(user.companyId!, id, roomId, input);
  return c.json(successResponse<Quote>(quote), 201);
});

// PATCH /api/quotes/:id/rooms/:roomId/items/:itemId - Update item
quoteRoutes.patch("/:id/rooms/:roomId/items/:itemId", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");
  const body = await c.req.json();
  const updates = updateQuoteItemSchema.parse(body);

  const quote = await getService().updateItem(user.companyId!, id, roomId, itemId, updates);
  return c.json(successResponse<Quote>(quote));
});

// PATCH /api/quotes/:id/rooms/:roomId/items/:itemId/public-name - Update item publicName
quoteRoutes.patch("/:id/rooms/:roomId/items/:itemId/public-name", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");
  const body = await c.req.json();
  const { publicName } = updateItemPublicNameSchema.parse(body);

  const quote = await getService().updateItemPublicName(user.companyId!, id, roomId, itemId, publicName);
  return c.json(successResponse<Quote>(quote));
});

// GET /api/quotes/:id/rooms/:roomId/items/:itemId/description - Get item description
quoteRoutes.get("/:id/rooms/:roomId/items/:itemId/description", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");

  const result = await getService().getItemDescription(user.companyId!, id, roomId, itemId);
  return c.json(successResponse<{ description?: string }>(result));
});

// PATCH /api/quotes/:id/rooms/:roomId/items/:itemId/description - Update item description (CRUD)
quoteRoutes.patch("/:id/rooms/:roomId/items/:itemId/description", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");
  const body = await c.req.json();
  const { description } = updateItemDescriptionSchema.parse(body);

  const quote = await getService().updateItemDescription(user.companyId!, id, roomId, itemId, description);
  return c.json(successResponse<Quote>(quote));
});

// DELETE /api/quotes/:id/rooms/:roomId/items/:itemId/description - Delete item description (CRUD)
quoteRoutes.delete("/:id/rooms/:roomId/items/:itemId/description", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");

  const quote = await getService().deleteItemDescription(user.companyId!, id, roomId, itemId);
  return c.json(successResponse<Quote>(quote));
});

// GET /api/quotes/:id/rooms/:roomId/items/:itemId/vat - Get item VAT (CRUD)
quoteRoutes.get("/:id/rooms/:roomId/items/:itemId/vat", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");

  const result = await getService().getItemVat(user.companyId!, id, roomId, itemId);
  return c.json(successResponse<{ vatRate?: number; vatAmount: number; totalPriceWithVat?: number }>(result));
});

// PATCH /api/quotes/:id/rooms/:roomId/items/:itemId/vat - Update item VAT (CRUD, supports vatRate = 0)
quoteRoutes.patch("/:id/rooms/:roomId/items/:itemId/vat", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");
  const body = await c.req.json();
  const parsed = updateItemVatSchema.parse(body);
  const vatRate = parsed.vatRate !== undefined ? parsed.vatRate : parsed.kdvRate;

  const quote = await getService().updateItemVat(user.companyId!, id, roomId, itemId, vatRate);
  return c.json(successResponse<Quote>(quote));
});

// DELETE /api/quotes/:id/rooms/:roomId/items/:itemId/vat - Delete item VAT (CRUD)
quoteRoutes.delete("/:id/rooms/:roomId/items/:itemId/vat", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");

  const quote = await getService().deleteItemVat(user.companyId!, id, roomId, itemId);
  return c.json(successResponse<Quote>(quote));
});

// DELETE /api/quotes/:id/rooms/:roomId/items/:itemId - Remove item
quoteRoutes.delete("/:id/rooms/:roomId/items/:itemId", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const roomId = c.req.param("roomId");
  const itemId = c.req.param("itemId");

  const quote = await getService().removeItem(user.companyId!, id, roomId, itemId);
  return c.json(successResponse<Quote>(quote));
});

// POST /api/quotes/:id/submit - Submit for approval
quoteRoutes.post("/:id/submit", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const quote = await getService().submitForApproval(user.companyId!, id);
  return c.json(successResponse<Quote>(quote));
});

// POST /api/quotes/:id/approve - Approve
quoteRoutes.post("/:id/approve", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const quote = await getService().approveQuote(user.companyId!, id);
  return c.json(successResponse<Quote>(quote));
});

// DELETE /api/quotes/:id - Delete quote (company admin only)
quoteRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await getService().deleteQuote(user.companyId!, id, user.role);
  return c.json(successResponse({message: "Quote deleted successfully"}));
});

// POST /api/quotes/:id/deny - Deny
quoteRoutes.post("/:id/deny", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const quote = await getService().denyQuote(user.companyId!, id);
  return c.json(successResponse<Quote>(quote));
});
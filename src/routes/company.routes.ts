import {Hono} from "hono";
import {CompanyService} from "@/services/company.service";
import {DemoDataService} from "@/services/demo-data.service";
import {authMiddleware} from "@/middleware/auth";
import {successResponse} from "@/utils/response";
import {z} from "zod";
import {companyNameInputSchema} from "@/types/company/company";
import {catalogNameInputSchema} from "@/types/vendor/vendor";
import {phoneNumberSchema} from "@/types/phone_number";
import {vatRateSchema} from "@/types/vat_rate";
import {type Env} from "@/types/hono";
import { fileResponseHeaders } from "@/utils/file-response";

export const companyRoutes = new Hono<Env>();
const companyService = new CompanyService();
const demoDataService = new DemoDataService();

// GET /companies/:id/logo/:type - Get company logo binary (public, must be registered BEFORE authMiddleware)
companyRoutes.get("/:id/logo/:type", async (c) => {
  const companyId = c.req.param("id");
  const type = c.req.param("type") as "mini" | "original";

  if (type !== "mini" && type !== "original") {
    return c.json({ success: false, error: { message: "Invalid logo type" } }, 400);
  }

  try {
    const { buffer, mimeType } = await companyService.getCompanyLogo(companyId, type);

    return new Response(buffer, {
      headers: {
        ...fileResponseHeaders(mimeType, null),
        "Content-Length": buffer.length.toString(),
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Cache-Control": "public, max-age=604800", // 1 week cache
      },
    });
  } catch (error: any) {
    return c.json({ success: false, error: { message: error.message } }, error.statusCode || 404);
  }
});

companyRoutes.use("*", authMiddleware);

const createCompanySchema = z.object({
  name: companyNameInputSchema,
  isSupplier: z.boolean().optional(),
  catalogName: catalogNameInputSchema,
});

companyRoutes.post("/", async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const {name, isSupplier, catalogName} = createCompanySchema.parse(body);

  const company = await companyService.createCompany(user._id!, name, isSupplier, catalogName);

  return c.json(successResponse(company), 201);
});

const inviteUserSchema = z.object({
  phone: phoneNumberSchema,
});

companyRoutes.post("/invite", async (c) => {
  const user = c.get("user");

  if (!user.companyId) {
    return c.json({success: false, error: {message: "Bir şirkete üye değilsiniz"}}, 400);
  }

  const body = await c.req.json();
  const {phone} = inviteUserSchema.parse(body);

  const invite = await companyService.inviteUser(user._id!, user.companyId, phone);

  return c.json(successResponse(invite), 201);
});

const respondInviteSchema = z.object({
  accept: z.boolean(),
});

companyRoutes.post("/invites/:id/respond", async (c) => {
  const user = c.get("user");
  const inviteId = c.req.param("id");
  const body = await c.req.json();
  const {accept} = respondInviteSchema.parse(body);

  await companyService.respondToInvite(user._id!, inviteId, accept);

  return c.json(successResponse({success: true}));
});

// GET /companies/invites - List all invites for the user's company
companyRoutes.get("/invites", async (c) => {
  const user = c.get("user");

  if (!user.companyId) {
    return c.json({success: false, error: {message: "Bir şirkete üye değilsiniz"}}, 400);
  }

  const invites = await companyService.getCompanyInvites(user._id!, user.companyId);

  return c.json(successResponse(invites));
});

// GET /companies/my-invites - List pending invites for the current user
companyRoutes.get("/my-invites", async (c) => {
  const user = c.get("user");

  const invites = await companyService.getMyInvites(user._id!);

  return c.json(successResponse(invites));
});

// GET /companies/my-join-request - The current user's join request waiting for approval, or null
companyRoutes.get("/my-join-request", async (c) => {
  return c.json(successResponse(await companyService.getMyJoinRequest(c.get("user")._id!)));
});

// DELETE /companies/my-join-request - Withdraw the waiting join request
companyRoutes.delete("/my-join-request", async (c) => {
  await companyService.withdrawJoinRequest(c.get("user")._id!);
  return c.json(successResponse({success: true}));
});

// GET /companies/join-requests - Join requests waiting for approval (admin only)
companyRoutes.get("/join-requests", async (c) => {
  return c.json(successResponse(await companyService.getJoinRequests(c.get("user")._id!)));
});

const respondJoinRequestSchema = z.object({
  approve: z.boolean(),
});

// POST /companies/join-requests/:id/respond - Approve or reject a join request (admin only)
companyRoutes.post("/join-requests/:id/respond", async (c) => {
  const {approve} = respondJoinRequestSchema.parse(await c.req.json());
  await companyService.respondToJoinRequest(c.get("user")._id!, c.req.param("id"), approve);
  return c.json(successResponse({success: true}));
});

// GET /companies/my-company - Get current user's company details
companyRoutes.get("/my-company", async (c) => {
  const user = c.get("user");
  const company = await companyService.getMyCompany(user._id!);
  return c.json(successResponse(company));
});

// GET /companies/demo-data - Counts of the sample records copied at signup (admin only)
companyRoutes.get("/demo-data", async (c) => {
  return c.json(successResponse(await demoDataService.getSummary(c.get("user"))));
});

// DELETE /companies/demo-data - Permanently delete the sample records copied at signup (admin only)
companyRoutes.delete("/demo-data", async (c) => {
  return c.json(successResponse(await demoDataService.deleteDemoData(c.get("user"))));
});

const updateCompanyNameSchema = z.object({
  name: companyNameInputSchema,
});

// PUT /companies/name - Update company name (admin only)
companyRoutes.put("/name", async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const {name} = updateCompanyNameSchema.parse(body);
  const company = await companyService.updateCompanyName(user._id!, name);
  return c.json(successResponse(company));
});

const updateDefaultVatSchema = z.object({
  /** null: varsayılan KDV kaldırılır */
  vatRate: vatRateSchema.nullable(),
});

// PUT /companies/default-vat - Firmanın varsayılan KDV'si (admin only)
companyRoutes.put("/default-vat", async (c) => {
  const user = c.get("user");
  const {vatRate} = updateDefaultVatSchema.parse(await c.req.json());
  const company = await companyService.updateDefaultVatRate(user._id!, vatRate);
  return c.json(successResponse(company));
});

// PUT /companies/catalog-only - Tedarikçi firmada satış ekranlarını gizle / göster (supplier admin only)
companyRoutes.put("/catalog-only", async (c) => {
  const {catalogOnly} = z.object({catalogOnly: z.boolean()}).parse(await c.req.json());
  return c.json(successResponse(await companyService.updateCatalogOnly(c.get("user")._id!, catalogOnly)));
});

// DELETE /companies/me - Delete company (owner only)
companyRoutes.delete("/me", async (c) => {
  const user = c.get("user");
  await companyService.deleteCompany(user._id!);
  return c.json(successResponse({success: true, message: "Company deleted successfully"}));
});

// POST /companies/leave - Leave current company
companyRoutes.post("/leave", async (c) => {
  const user = c.get("user");
  await companyService.leaveCompany(user._id!);
  return c.json(successResponse({success: true}));
});

// DELETE /companies/invites/:inviteId - Delete an invite
companyRoutes.delete("/invites/:inviteId", async (c) => {
  const user = c.get("user");
  const inviteId = c.req.param("inviteId");
  await companyService.deleteInvite(user._id!, inviteId);
  return c.json(successResponse({success: true}));
});

// GET /companies/:id/users - Get users of a company
companyRoutes.get("/:id/users", async (c) => {
  const user = c.get("user");
  const companyId = c.req.param("id");
  const users = await companyService.getCompanyUsers(user._id!, companyId);
  return c.json(successResponse(users));
});

// POST /companies/:id/users/:userId/promote - Promote user to admin
companyRoutes.post("/:id/users/:userId/promote", async (c) => {
  const user = c.get("user");
  const companyId = c.req.param("id");
  const targetUserId = c.req.param("userId");
  await companyService.promoteUser(user._id!, companyId, targetUserId);
  return c.json(successResponse({success: true}));
});

// POST /companies/:id/users/:userId/demote - Demote user from admin
companyRoutes.post("/:id/users/:userId/demote", async (c) => {
  const user = c.get("user");
  const companyId = c.req.param("id");
  const targetUserId = c.req.param("userId");
  await companyService.demoteUser(user._id!, companyId, targetUserId);
  return c.json(successResponse({success: true}));
});

// DELETE /companies/:id/users/:userId - Remove user from company
companyRoutes.delete("/:id/users/:userId", async (c) => {
  const user = c.get("user");
  const companyId = c.req.param("id");
  const targetUserId = c.req.param("userId");
  await companyService.removeUserFromCompany(user._id!, companyId, targetUserId);
  return c.json(successResponse({success: true}));
});

// POST /companies/:id/logo - Upload company logo (expects multipart/form-data with original and/or mini file fields)
companyRoutes.post("/:id/logo", async (c) => {
  const user = c.get("user");
  const companyId = c.req.param("id");

  try {
    const formData = await c.req.formData();
    const originalFile = formData.get("original") as File | null;
    const miniFile = formData.get("mini") as File | null;

    if (!originalFile && !miniFile) {
      return c.json({ success: false, error: { message: "No logo files provided" } }, 400);
    }

    const files: {
      original?: { filename: string; mimeType: string; data: Buffer };
      mini?: { filename: string; mimeType: string; data: Buffer };
    } = {};

    if (originalFile) {
      files.original = {
        filename: originalFile.name,
        mimeType: originalFile.type,
        data: Buffer.from(await originalFile.arrayBuffer()),
      };
    }

    if (miniFile) {
      files.mini = {
        filename: miniFile.name,
        mimeType: miniFile.type,
        data: Buffer.from(await miniFile.arrayBuffer()),
      };
    }

    const company = await companyService.uploadCompanyLogo(user._id!, companyId, files);
    return c.json(successResponse(company));
  } catch (error: any) {
    return c.json({ success: false, error: { message: error.message } }, error.statusCode || 500);
  }
});

// DELETE /companies/:id/logo - Delete company logo
companyRoutes.delete("/:id/logo", async (c) => {
  const user = c.get("user");
  const companyId = c.req.param("id");

  try {
    const company = await companyService.deleteCompanyLogo(user._id!, companyId);
    return c.json(successResponse(company));
  } catch (error: any) {
    return c.json({ success: false, error: { message: error.message } }, error.statusCode || 500);
  }
});

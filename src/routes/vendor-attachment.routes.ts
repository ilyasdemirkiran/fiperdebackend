import { Hono } from "hono";
import type { Env } from "@/types/hono";
import { type UploadAttachmentInput, VendorAttachmentService } from "@/services/vendor-attachment.service";
import { successResponse } from "@/utils/response";
import {authMiddleware, requireCompany} from "@/middleware/auth";
import { Binary } from "mongodb";
import { signAttachmentLink } from "@/utils/attachment-link";
import { fileResponseHeaders } from "@/utils/file-response";

export const vendorAttachmentRoutes = new Hono<Env>();

let service: VendorAttachmentService | null = null;

function getService(): VendorAttachmentService {
  if (!service) {
    service = new VendorAttachmentService();
  }
  return service;
}

// Apply auth middleware
vendorAttachmentRoutes.use("*", authMiddleware, requireCompany);

// GET /api/vendors/:vendorId/attachments - List attachments for vendor (metadata only)
vendorAttachmentRoutes.get("/:vendorId/attachments", async (c) => {
  const user = c.get("user");
  const vendorId = c.req.param("vendorId");

  const attachments = await getService().listAttachmentsByVendor(vendorId, user.companyId!);

  return c.json(successResponse(attachments));
});

// GET /api/vendors/:vendorId/attachments/:attachmentId - Get attachment metadata
vendorAttachmentRoutes.get("/:vendorId/attachments/:attachmentId", async (c) => {
  const user = c.get("user");
  const attachmentId = c.req.param("attachmentId");

  const attachment = await getService().getAttachmentMetadata(attachmentId, user.companyId!);

  return c.json(successResponse(attachment));
});

// GET /api/vendors/:vendorId/attachments/:attachmentId/public-link - Office görüntüleyici için süreli imzalı bağlantı
vendorAttachmentRoutes.get("/:vendorId/attachments/:attachmentId/public-link", async (c) => {
  const user = c.get("user");
  const attachmentId = c.req.param("attachmentId");

  // Dosya bu firmanın değilse 404 (başka firmanın dosyasına bağlantı üretilemez)
  await getService().getAttachmentMetadata(attachmentId, user.companyId!);
  const {token, expiresAt} = await signAttachmentLink(attachmentId, user.companyId!);

  return c.json(successResponse({path: `/public/attachments/${attachmentId}?t=${encodeURIComponent(token)}`, expiresAt}));
});

// GET /api/vendors/:vendorId/attachments/:attachmentId/preview - Preview file (raw)
vendorAttachmentRoutes.get("/:vendorId/attachments/:attachmentId/preview", async (c) => {
  const user = c.get("user");
  const attachmentId = c.req.param("attachmentId");

  const attachment = await getService().getAttachment(attachmentId, user.companyId!);
  const binaryData = (attachment.data as Binary).buffer;
  const buffer = Buffer.from(binaryData);
  const mimeType = attachment.mimeType;
  const filename = attachment.filename;

  return new Response(buffer, {
    headers: {
      ...fileResponseHeaders(mimeType, filename, "inline"),
      "Content-Length": buffer.length.toString(),
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
});

// GET /api/vendors/:vendorId/attachments/:attachmentId/download - Download PDF
vendorAttachmentRoutes.get("/:vendorId/attachments/:attachmentId/download", async (c) => {
  const user = c.get("user");
  const attachmentId = c.req.param("attachmentId");

  const attachment = await getService().getAttachment(attachmentId, user.companyId!);

  const buffer = (attachment.data as Binary).buffer;
  return new Response(buffer, {
    headers: {
      ...fileResponseHeaders(attachment.mimeType, attachment.filename, "attachment"),
      "Content-Length": attachment.size.toString(),
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
});

// POST /api/vendors/:vendorId/attachments - Upload PDF to company DB
vendorAttachmentRoutes.post("/:vendorId/attachments", async (c) => {
  const user = c.get("user");
  const vendorId = c.req.param("vendorId");

  const formData = await c.req.formData();
  const file = formData.get("file") as File;
  const title = formData.get("title") as string;
  const description = formData.get("description") as string || "";

  if (!file) {
    return c.json({ success: false, error: { message: "No file provided" } }, 400);
  }

  if (!title) {
    return c.json({ success: false, error: { message: "Title is required" } }, 400);
  }

  const input: UploadAttachmentInput = {
    title,
    description,
    filename: file.name,
    mimeType: file.type,
    size: file.size,
    data: Buffer.from(await file.arrayBuffer()),
  };

  const attachment = await getService().uploadAttachment(
    user.companyId!,
    vendorId,
    user._id!.toString(),
    user.name,
    input
  );

  return c.json(successResponse(attachment), 201);
});

// DELETE /api/vendors/:vendorId/attachments/:attachmentId - Delete attachment
vendorAttachmentRoutes.delete("/:vendorId/attachments/:attachmentId", async (c) => {
  const user = c.get("user");
  const attachmentId = c.req.param("attachmentId");

  await getService().deleteAttachment(attachmentId, user.companyId!);

  return c.json(successResponse({ message: "Attachment deleted successfully" }));
});

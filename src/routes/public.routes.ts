import {Hono} from "hono";
import {VendorAttachmentService} from "@/services/vendor-attachment.service";
import {Binary} from "mongodb";
import {verifyAttachmentLink} from "@/utils/attachment-link";
import {fileResponseHeaders} from "@/utils/file-response";

export const publicRoutes = new Hono();

let attachmentService: VendorAttachmentService | null = null;

function getAttachmentService(): VendorAttachmentService {
  if (!attachmentService) {
    attachmentService = new VendorAttachmentService();
  }
  return attachmentService;
}

const forbidden = {success: false, error: {message: "Invalid or expired link", code: 403, reason: "INVALID_LINK"}};

// GET /api/public/attachments/:attachmentId?t=<imzalı belirteç> - Oturumsuz önizleme (Office görüntüleyici)
// Belirteç GET /api/vendors/:vendorId/attachments/:attachmentId/public-link ile alınır.
publicRoutes.get("/attachments/:attachmentId", async (c) => {
  const attachmentId = c.req.param("attachmentId");
  const token = c.req.query("t");

  const link = token ? await verifyAttachmentLink(token) : null;
  if (!link || link.aid !== attachmentId) {
    return c.json(forbidden, 403);
  }

  const attachment = await getAttachmentService().getAttachment(attachmentId, link.cid);
  const binaryData = (attachment.data as Binary).buffer;
  const buffer = Buffer.from(binaryData);

  return new Response(buffer, {
    headers: {
      ...fileResponseHeaders(attachment.mimeType, attachment.filename, "inline"),
      "Content-Length": buffer.length.toString(),
      "Cache-Control": "private, no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
});

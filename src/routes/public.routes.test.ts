import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {Hono} from "hono";
import {Binary} from "mongodb";
import {publicRoutes} from "./public.routes";
import {vendorAttachmentRoutes} from "./vendor-attachment.routes";
import {VendorAttachmentService} from "@/services/vendor-attachment.service";
import {UserRepository} from "@/repositories/user.repository";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import {signAttachmentLink} from "@/utils/attachment-link";
import {signAuthToken} from "@/utils/jwt";
import {errorHandler, AppError} from "@/middleware/error-handler";
import type {Env} from "@/types/hono";

const pdf = {
  _id: "att-1",
  filename: "Fiyat Listesi.pdf",
  mimeType: "application/pdf",
  size: 4,
  data: new Binary(Buffer.from("%PDF")),
};

describe("GET /api/public/attachments/:id (signed links)", () => {
  let app: Hono;
  let spies: Array<{ mockRestore: () => void }> = [];
  let getAttachment: ReturnType<typeof spyOn>;

  beforeEach(() => {
    app = new Hono();
    app.onError(errorHandler);
    app.route("/api/public", publicRoutes);
    getAttachment = spyOn(VendorAttachmentService.prototype, "getAttachment").mockResolvedValue(pdf as any);
    spies.push(getAttachment);
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    spies = [];
  });

  it("refuses a bare id (no more lookup across every company)", async () => {
    const res = await app.request("/api/public/attachments/att-1");
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error.reason).toBe("INVALID_LINK");
    expect(getAttachment).not.toHaveBeenCalled();
  });

  it("refuses a link issued for another attachment", async () => {
    const {token} = await signAttachmentLink("att-2", "comp-1");
    const res = await app.request(`/api/public/attachments/att-1?t=${encodeURIComponent(token)}`);
    expect(res.status).toBe(403);
    expect(getAttachment).not.toHaveBeenCalled();
  });

  it("refuses an expired link", async () => {
    const {token} = await signAttachmentLink("att-1", "comp-1", -5);
    expect((await app.request(`/api/public/attachments/att-1?t=${encodeURIComponent(token)}`)).status).toBe(403);
  });

  it("serves the file from the company the link was issued for", async () => {
    const {token} = await signAttachmentLink("att-1", "comp-1");
    const res = await app.request(`/api/public/attachments/att-1?t=${encodeURIComponent(token)}`);
    expect(res.status).toBe(200);
    expect(getAttachment).toHaveBeenCalledWith("att-1", "comp-1");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toStartWith("inline;");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.text()).toBe("%PDF");
  });

  it("downloads an uploaded HTML file instead of rendering it on the API domain", async () => {
    getAttachment.mockResolvedValue({...pdf, filename: "x.html", mimeType: "text/html", data: new Binary(Buffer.from("<script>alert(1)</script>"))} as any);
    const {token} = await signAttachmentLink("att-1", "comp-1");
    const res = await app.request(`/api/public/attachments/att-1?t=${encodeURIComponent(token)}`);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toStartWith("attachment;");
  });
});

describe("GET /api/vendors/:vendorId/attachments/:id/public-link", () => {
  let app: Hono<Env>;
  let spies: Array<{ mockRestore: () => void }> = [];
  let metadata: ReturnType<typeof spyOn>;
  const user = {_id: "user-1", companyId: "comp-1", role: "user", name: "A", surname: "B"};

  beforeEach(() => {
    app = new Hono<Env>();
    app.onError(errorHandler);
    app.route("/api/vendors", vendorAttachmentRoutes);
    app.route("/api/public", publicRoutes);
    spies.push(spyOn(UserRepository.prototype, "findById").mockResolvedValue(user as any));
    spies.push(spyOn(UserCredentialsRepository.prototype, "findById").mockResolvedValue({_id: "user-1", tokenVersion: 0} as any));
    metadata = spyOn(VendorAttachmentService.prototype, "getAttachmentMetadata").mockResolvedValue({_id: "att-1"} as any);
    spies.push(metadata);
    spies.push(spyOn(VendorAttachmentService.prototype, "getAttachment").mockResolvedValue(pdf as any));
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    spies = [];
  });

  const auth = async () => ({Authorization: `Bearer ${await signAuthToken("user-1", 0)}`});

  it("requires a session", async () => {
    expect((await app.request("/api/vendors/v1/attachments/att-1/public-link")).status).toBe(401);
  });

  it("issues a working, company-bound link for the user's own attachment", async () => {
    const res = await app.request("/api/vendors/v1/attachments/att-1/public-link", {headers: await auth()});
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(metadata).toHaveBeenCalledWith("att-1", "comp-1");
    expect(body.data.path).toStartWith("/public/attachments/att-1?t=");
    expect(new Date(body.data.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const file = await app.request(`/api${body.data.path}`);
    expect(file.status).toBe(200);
  });

  it("does not issue a link for an attachment of another company", async () => {
    metadata.mockRejectedValue(new AppError(404, "Attachment not found", "ATTACHMENT_NOT_FOUND"));
    const res = await app.request("/api/vendors/v1/attachments/foreign/public-link", {headers: await auth()});
    expect(res.status).toBe(404);
  });

  it("is blocked for a user without a company", async () => {
    (UserRepository.prototype.findById as any).mockResolvedValue({...user, companyId: undefined});
    const res = await app.request("/api/vendors/v1/attachments/att-1/public-link", {headers: await auth()});
    expect(res.status).toBe(403);
    expect(metadata).not.toHaveBeenCalled();
  });
});

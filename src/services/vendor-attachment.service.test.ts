import { describe, expect, it, beforeEach, mock, spyOn } from "bun:test";
import { MAX_ATTACHMENT_BYTES, VendorAttachmentService } from "./vendor-attachment.service";
import { VendorDocumentRepository } from "@/repositories/vendor-document.repository";
import { VendorRepository } from "@/repositories/vendor.repository";
import { AppError } from "@/middleware/error-handler";
import { logger } from "@/utils/logger";
import { ObjectId, Binary } from "mongodb";

describe("VendorAttachmentService", () => {
  let service: VendorAttachmentService;
  let mockDocRepo: Partial<VendorDocumentRepository>;
  let mockVendorRepo: Partial<VendorRepository>;

  const companyId = "company-123";
  const vendorId = new ObjectId().toString();
  const attachmentId = new ObjectId().toString();

  beforeEach(() => {
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "error").mockImplementation(() => {});

    mockDocRepo = {
      create: mock(),
      findById: mock(),
      findAllByVendorId: mock(),
      delete: mock(),
      deleteByVendorId: mock(),
    };

    mockVendorRepo = {
      findById: mock(),
    };

    service = new VendorAttachmentService(
      mockDocRepo as VendorDocumentRepository,
      mockVendorRepo as VendorRepository
    );
  });

  describe("vendor connected to a supplier company", () => {
    const upload = () =>
      service.uploadAttachment(companyId, vendorId, "u", "U", { filename: "a.pdf", mimeType: "application/pdf", title: "a", size: 1, data: Buffer.from("a") });

    beforeEach(() => {
      (mockDocRepo.findById as any).mockResolvedValue({ _id: attachmentId, vendorId: new ObjectId(vendorId) });
      (mockDocRepo.delete as any).mockResolvedValue(true);
      (mockDocRepo.create as any).mockResolvedValue({ _id: attachmentId });
      (mockDocRepo.findAllByVendorId as any).mockResolvedValue([{ _id: attachmentId }]);
    });

    it("lists nothing and rejects uploading and deleting", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: vendorId, supplierLink: "active" });
      expect(await service.listAttachmentsByVendor(vendorId, companyId)).toEqual([]);
      await expect(upload()).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
      await expect(service.deleteAttachment(attachmentId, companyId)).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
      expect(mockDocRepo.create).not.toHaveBeenCalled();
      expect(mockDocRepo.delete).not.toHaveBeenCalled();
    });

    it("brings the old documents back when the connection ended", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: vendorId, supplierLink: "ended" });
      expect(await service.listAttachmentsByVendor(vendorId, companyId)).toHaveLength(1);
      await upload();
      await service.deleteAttachment(attachmentId, companyId);
      expect(mockDocRepo.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe("uploadAttachment", () => {
    it("should reject disallowed file extension and mime type", async () => {
      expect(
        service.uploadAttachment(companyId, vendorId, "user-1", "User One", {
          filename: "malicious.exe",
          mimeType: "application/x-msdownload",
          title: "Bad File",
          size: 1024,
          data: Buffer.from("bad content"),
        })
      ).rejects.toThrow(AppError);
    });

    it("should reject a file too large to store with the reason, before touching the database", async () => {
      const upload = service.uploadAttachment(companyId, vendorId, "user-1", "User One", {
        filename: "katalog.pdf",
        mimeType: "application/pdf",
        title: "Katalog",
        size: MAX_ATTACHMENT_BYTES + 1,
        data: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
      });

      const error = await upload.then(() => null, (e: unknown) => e as AppError);
      expect(error).toBeInstanceOf(AppError);
      expect(error?.statusCode).toBe(413);
      expect(error?.code).toBe("FILE_TOO_LARGE");
      expect(mockDocRepo.create).not.toHaveBeenCalled();
    });

    it("should allow file if extension is allowed even if mime type is generic", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(vendorId),
        name: "Test Vendor",
      });

      const fakeDoc = {
        _id: new ObjectId(),
        title: "Test PDF",
        filename: "test.pdf",
        mimeType: "application/octet-stream",
        size: 500,
        data: new Binary(Buffer.from("dummy")),
      };
      (mockDocRepo.create as any).mockResolvedValue(fakeDoc);

      const result = await service.uploadAttachment(companyId, vendorId, "user-1", "User One", {
        filename: "test.pdf",
        mimeType: "application/octet-stream",
        title: "Test PDF",
        size: 500,
        data: Buffer.from("dummy"),
      });

      expect(result.filename).toBe("test.pdf");
      expect(mockDocRepo.create).toHaveBeenCalled();
    });

    it("should throw 404 if vendor does not exist", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(null);

      expect(
        service.uploadAttachment(companyId, vendorId, "user-1", "User One", {
          filename: "doc.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          title: "Contract",
          size: 2048,
          data: Buffer.from("data"),
        })
      ).rejects.toThrow(new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND"));
    });

    it("should create attachment and strip raw binary data from returned metadata", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(vendorId),
        name: "Test Vendor",
      });

      const fakeDoc = {
        _id: new ObjectId(),
        title: "Price List",
        filename: "prices.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size: 1024,
        data: new Binary(Buffer.from("excel data")),
      };
      (mockDocRepo.create as any).mockResolvedValue(fakeDoc);

      const result = await service.uploadAttachment(companyId, vendorId, "user-1", "User One", {
        filename: "prices.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        title: "Price List",
        size: 1024,
        data: Buffer.from("excel data"),
      });

      expect(result.title).toBe("Price List");
      expect((result as any).data).toBeUndefined();
    });
  });

  describe("getAttachment", () => {
    it("should return attachment with binary data if found", async () => {
      const fakeDoc = {
        _id: new ObjectId(attachmentId),
        filename: "image.png",
        data: new Binary(Buffer.from("img")),
      };
      (mockDocRepo.findById as any).mockResolvedValue(fakeDoc);

      const result = await service.getAttachment(attachmentId, companyId);
      expect(result._id?.toString()).toBe(attachmentId);
      expect(result.data).toBeDefined();
    });

    it("should throw 404 if attachment is not found", async () => {
      (mockDocRepo.findById as any).mockResolvedValue(null);

      expect(service.getAttachment(attachmentId, companyId)).rejects.toThrow(
        new AppError(404, `Attachment not found: ${attachmentId}`, "ATTACHMENT_NOT_FOUND")
      );
    });
  });

  describe("getAttachmentMetadata", () => {
    it("should return metadata without binary data", async () => {
      const fakeDoc = {
        _id: new ObjectId(attachmentId),
        filename: "image.png",
        data: new Binary(Buffer.from("img")),
      };
      (mockDocRepo.findById as any).mockResolvedValue(fakeDoc);

      const result = await service.getAttachmentMetadata(attachmentId, companyId);
      expect(result._id?.toString()).toBe(attachmentId);
      expect((result as any).data).toBeUndefined();
    });

    it("should throw 404 if attachment not found", async () => {
      (mockDocRepo.findById as any).mockResolvedValue(null);

      expect(service.getAttachmentMetadata(attachmentId, companyId)).rejects.toThrow(
        new AppError(404, "Attachment not found", "ATTACHMENT_NOT_FOUND")
      );
    });
  });

  describe("listAttachmentsByVendor", () => {
    it("should throw 404 if vendor does not exist", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(null);

      expect(service.listAttachmentsByVendor(vendorId, companyId)).rejects.toThrow(
        new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND")
      );
    });

    it("should list all attachments for vendor", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: new ObjectId(vendorId) });
      (mockDocRepo.findAllByVendorId as any).mockResolvedValue([
        { _id: new ObjectId(), filename: "file1.pdf" },
        { _id: new ObjectId(), filename: "file2.pdf" },
      ]);

      const list = await service.listAttachmentsByVendor(vendorId, companyId);
      expect(list).toHaveLength(2);
      expect(list[0]!.filename).toBe("file1.pdf");
    });
  });

  describe("deleteAttachment", () => {
    beforeEach(() => {
      (mockDocRepo.findById as any).mockResolvedValue({ _id: attachmentId, vendorId: new ObjectId(vendorId) });
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: vendorId });
    });

    it("should delete attachment successfully", async () => {
      (mockDocRepo.delete as any).mockResolvedValue(true);

      await expect(service.deleteAttachment(attachmentId, companyId)).resolves.toBeUndefined();
      expect(mockDocRepo.delete).toHaveBeenCalledWith(attachmentId, companyId);
    });

    it("should throw 404 if delete returns false", async () => {
      (mockDocRepo.delete as any).mockResolvedValue(false);

      expect(service.deleteAttachment(attachmentId, companyId)).rejects.toThrow(
        new AppError(404, "Attachment/Document not found", "ATTACHMENT_NOT_FOUND")
      );
    });
  });

  describe("deleteAllAttachmentsForVendor", () => {
    it("should return count of deleted attachments", async () => {
      (mockDocRepo.deleteByVendorId as any).mockResolvedValue(3);

      const count = await service.deleteAllAttachmentsForVendor(vendorId, companyId);
      expect(count).toBe(3);
      expect(mockDocRepo.deleteByVendorId).toHaveBeenCalledWith(vendorId, companyId);
    });
  });
});

import { describe, expect, it, mock, beforeEach, spyOn } from "bun:test";
import { VendorService } from "./vendor.service";
import { AppError } from "@/middleware/error-handler";
import type { VendorRepository } from "@/repositories/vendor.repository";
import type { ProductRepository } from "@/repositories/product.repository";
import type { VendorDocumentRepository } from "@/repositories/vendor-document.repository";
import type { VendorPriceRateRepository } from "@/repositories/vendor-price-rate.repository";
import type { Vendor } from "@/types/vendor/vendor";
import { ObjectId } from "mongodb";
import { Timestamp } from "firebase-admin/firestore";
import { logger } from "@/utils/logger";

describe("VendorService Unit Tests", () => {
  let vendorService: VendorService;
  let mockVendorRepo: Partial<VendorRepository>;
  let mockProductRepo: Partial<ProductRepository>;
  let mockDocRepo: Partial<VendorDocumentRepository>;
  let mockPriceRateRepo: Partial<VendorPriceRateRepository>;

  const companyId = "comp-1";
  const vendorId = "507f1f77bcf86cd799439011";

  let assertCategory: ReturnType<typeof mock>;

  beforeEach(() => {
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "error").mockImplementation(() => {});
    spyOn(logger, "warn").mockImplementation(() => {});

    mockVendorRepo = {
      create: mock(),
      findById: mock(),
      findAll: mock(),
      exists: mock(),
      update: mock(),
      setFields: mock(),
      delete: mock(),
    };

    mockProductRepo = {
      deleteByVendorId: mock(),
      bulkCreate: mock(),
    };

    mockDocRepo = {
      findAllByVendorId: mock(),
      findById: mock(),
      create: mock(),
      delete: mock(),
      deleteByVendorId: mock(),
    };

    mockPriceRateRepo = {
      findByVendorIds: mock(),
      bulkUpsert: mock(),
    };

    assertCategory = mock(async (_companyId: string, id: string) => {
      if (id === "yok") throw new AppError(400, "Product group not found", "CATEGORY_NOT_FOUND");
    });
    vendorService = new VendorService(
      mockVendorRepo as VendorRepository,
      mockProductRepo as ProductRepository,
      mockDocRepo as VendorDocumentRepository,
      mockPriceRateRepo as VendorPriceRateRepository,
      { assertExists: assertCategory }
    );
  });

  describe("bulk products", () => {
    const products = [
      { name: "Kadife", code: "KD-01", price: 100, currency: "TRY" as const },
      { name: "Tül", code: "TL-01", price: 20, currency: "USD" as const },
    ];
    const created = { _id: new ObjectId(vendorId), name: "Mavi Kumaş" };

    it("creates the vendor and its products", async () => {
      (mockVendorRepo.create as any).mockResolvedValue(created);
      (mockProductRepo.bulkCreate as any).mockImplementation(async (p: any[]) => p);

      const result = await vendorService.createVendorWithProducts(companyId, { name: "Mavi Kumaş" }, products);

      expect(result.productCount).toBe(2);
      const [rows, id, company] = (mockProductRepo.bulkCreate as any).mock.calls[0];
      expect(rows[0]).toMatchObject({ ...products[0], vendorName: "Mavi Kumaş" });
      expect([id, company]).toEqual([vendorId, companyId]);
    });

    it("removes the vendor when its products cannot be saved", async () => {
      (mockVendorRepo.create as any).mockResolvedValue(created);
      (mockProductRepo.bulkCreate as any).mockRejectedValue(new Error("write failed"));

      await expect(
        vendorService.createVendorWithProducts(companyId, { name: "Mavi Kumaş" }, products)
      ).rejects.toThrow("write failed");
      expect(mockProductRepo.deleteByVendorId).toHaveBeenCalledWith(vendorId, companyId);
      expect(mockVendorRepo.delete).toHaveBeenCalledWith(vendorId, companyId);
    });

    it("adds products without a code, leaving the field out", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(created);
      (mockProductRepo.bulkCreate as any).mockImplementation(async (p: any[]) => p);

      await vendorService.addProducts(companyId, vendorId, [
        { name: "Kadife", code: null, price: 100, currency: "TRY" },
        { name: "Tül", price: 20, currency: "USD" },
      ]);

      const [rows] = (mockProductRepo.bulkCreate as any).mock.calls[0];
      expect(rows.map((r: any) => "code" in r)).toEqual([false, false]);
    });

    it("adds products with their group, checking each group once", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(created);
      (mockProductRepo.bulkCreate as any).mockImplementation(async (p: any[]) => p);

      await vendorService.addProducts(companyId, vendorId, [
        { name: "Tül 1", price: 10, currency: "TRY", categoryId: "tul" },
        { name: "Tül 2", price: 12, currency: "TRY", categoryId: "tul" },
        { name: "Ray", price: 5, currency: "TRY", categoryId: null },
      ]);

      const [rows] = (mockProductRepo.bulkCreate as any).mock.calls[0];
      expect(rows.map((r: any) => r.categoryId)).toEqual(["tul", "tul", undefined]);
      expect("categoryId" in rows[2]).toBe(false);
      expect(assertCategory).toHaveBeenCalledTimes(1);
    });

    it("refuses an unknown group before creating the vendor", async () => {
      await expect(
        vendorService.createVendorWithProducts(companyId, { name: "Mavi Kumaş" }, [
          { name: "Kadife", price: 100, currency: "TRY", categoryId: "yok" },
        ])
      ).rejects.toThrow(AppError);
      expect(mockVendorRepo.create).not.toHaveBeenCalled();
      expect(mockProductRepo.bulkCreate).not.toHaveBeenCalled();
    });

    it("does not add products to a vendor managed by a supplier company", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ ...created, supplierLink: "active" });

      await expect(vendorService.addProducts(companyId, vendorId, products)).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
      expect(mockProductRepo.bulkCreate).not.toHaveBeenCalled();
    });

    it("does not add products to an unknown vendor", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(null);

      await expect(vendorService.addProducts(companyId, vendorId, products)).rejects.toThrow(AppError);
      expect(mockProductRepo.bulkCreate).not.toHaveBeenCalled();
    });
  });

  describe("createVendor & getVendor", () => {
    it("should create vendor in company successfully", async () => {
      const generatedId = new ObjectId();
      (mockVendorRepo.create as any).mockImplementation((v: any) =>
        Promise.resolve({ ...v, _id: generatedId })
      );

      const result = await vendorService.createVendor(companyId, {
        name: "Somfy Motor",
        phone: "+902120000000",
      });

      expect(result.name).toBe("Somfy Motor");
      expect(result._id).toEqual(generatedId);
    });

    it("should throw AppError(404) if vendor not found", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(null);

      expect(vendorService.getVendor(companyId, "missing")).rejects.toThrow(
        new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND")
      );
    });
  });

  describe("updateVendor", () => {
    it("sets filled fields and unsets the ones emptied in the form", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ name: "Eski" });
      (mockVendorRepo.setFields as any).mockResolvedValue({ _id: vendorId, name: "Somfy Motor" });

      await vendorService.updateVendor(companyId, vendorId, {
        name: "Somfy Motor",
        address: "Siteler",
        description: undefined,
        phone: undefined,
      });

      expect(mockVendorRepo.setFields).toHaveBeenCalledWith(
        vendorId,
        { name: "Somfy Motor", address: "Siteler" },
        ["description", "phone"],
        companyId
      );
    });

    it("sets or clears the VAT, and keeps it when an older app does not send it", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ name: "Eski" });
      (mockVendorRepo.setFields as any).mockResolvedValue({ _id: vendorId, name: "Somfy" });

      await vendorService.updateVendor(companyId, vendorId, { name: "Somfy", vatRate: 0 });
      expect(mockVendorRepo.setFields).toHaveBeenLastCalledWith(vendorId, { name: "Somfy", vatRate: 0 }, [], companyId);

      await vendorService.updateVendor(companyId, vendorId, { name: "Somfy", vatRate: null });
      expect(mockVendorRepo.setFields).toHaveBeenLastCalledWith(vendorId, { name: "Somfy" }, ["vatRate"], companyId);

      await vendorService.updateVendor(companyId, vendorId, { name: "Somfy" });
      expect(mockVendorRepo.setFields).toHaveBeenLastCalledWith(vendorId, { name: "Somfy" }, [], companyId);
    });

    it("throws AppError(404) if the vendor does not exist", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(null);
      expect(vendorService.updateVendor(companyId, vendorId, { name: "X" })).rejects.toThrow(AppError);
    });

    it("rejects every change to a connected supplier, and allows only the VAT on the supplier's own copy", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ name: "Kumaş", phone: "+905321234567", supplierLink: "active" });
      (mockVendorRepo.setFields as any).mockResolvedValue({ name: "Kumaş" });

      await expect(vendorService.updateVendor(companyId, "v1", { name: "Başka" })).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
      await expect(vendorService.updateVendor(companyId, "v1", { phone: undefined })).rejects.toMatchObject({ statusCode: 403 });
      expect(mockVendorRepo.setFields).not.toHaveBeenCalled();

      await expect(vendorService.updateVendor(companyId, "v1", { vatRate: 20 })).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
      expect(mockVendorRepo.setFields).not.toHaveBeenCalled();

      (mockVendorRepo.findById as any).mockResolvedValue({ name: "Kumaş", phone: "+905321234567", supplierLink: "own" });
      await vendorService.updateVendor(companyId, "v1", { name: "Kumaş", phone: "+905321234567", city: undefined, vatRate: 20 });
      expect(mockVendorRepo.setFields).toHaveBeenCalledWith("v1", { vatRate: 20 }, [], companyId);
    });
  });

  describe("deleteVendor (Cascading Deletion)", () => {
    it("should throw AppError(404) if vendor does not exist", async () => {
      (mockVendorRepo.exists as any).mockResolvedValue(false);

      expect(vendorService.deleteVendor(companyId, "missing")).rejects.toThrow(
        new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND")
      );
    });

    it("should delete vendor and cascade delete all associated products and documents", async () => {
      (mockVendorRepo.exists as any).mockResolvedValue(true);
      (mockVendorRepo.delete as any).mockResolvedValue(true);
      (mockProductRepo.deleteByVendorId as any).mockResolvedValue(5);
      (mockDocRepo.deleteByVendorId as any).mockResolvedValue(2);

      await vendorService.deleteVendor(companyId, vendorId);

      expect(mockProductRepo.deleteByVendorId).toHaveBeenCalledWith(vendorId, companyId);
      expect(mockDocRepo.deleteByVendorId).toHaveBeenCalledWith(vendorId, companyId);
      expect(mockVendorRepo.delete).toHaveBeenCalledWith(vendorId, companyId);
    });
  });

  describe("Vendor Price Rates", () => {
    it("should throw AppError(403) if user is not admin when updating price rates", async () => {
      expect(
        vendorService.updatePriceRates(companyId, "user", [])
      ).rejects.toThrow(new AppError(403, "Only admin users can perform this operation", "FORBIDDEN"));
    });

    it("should bulk update price rates for admin", async () => {
      (mockPriceRateRepo.bulkUpsert as any).mockResolvedValue(undefined);

      await vendorService.updatePriceRates(companyId, "admin", [{ vendorId: new ObjectId(), rate: 10 }] as any);

      expect(mockPriceRateRepo.bulkUpsert).toHaveBeenCalled();
    });
  });

  describe("Vendor Documents", () => {
    it("should throw AppError(404) if vendor does not exist when uploading document", async () => {
      (mockVendorRepo.exists as any).mockResolvedValue(false);

      expect(
        vendorService.uploadDocument(companyId, "missing", "user-1", "User One", {
          filename: "price.pdf",
          mimeType: "application/pdf",
          data: Buffer.from("pdf-data"),
        })
      ).rejects.toThrow(new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND"));
    });

    it("should throw AppError(400) if uploaded document has unsupported MIME type", async () => {
      (mockVendorRepo.exists as any).mockResolvedValue(true);

      expect(
        vendorService.uploadDocument(companyId, vendorId, "user-1", "User One", {
          filename: "bad.exe",
          mimeType: "application/x-msdownload",
          data: Buffer.from("bad-data"),
        })
      ).rejects.toThrow(
        new AppError(400, "Invalid file type. Only PDF and Excel files are allowed.", "INVALID_FILE_TYPE")
      );
    });

    it("should successfully upload valid PDF document", async () => {
      (mockVendorRepo.exists as any).mockResolvedValue(true);
      (mockDocRepo.create as any).mockImplementation((doc: any) =>
        Promise.resolve({ ...doc, _id: new ObjectId(), vendorId: new ObjectId(vendorId) })
      );

      const result = await vendorService.uploadDocument(companyId, vendorId, "user-1", "User One", {
        filename: "fiyat_listesi.pdf",
        mimeType: "application/pdf",
        data: Buffer.from("pdf-binary-data"),
      });

      expect(result.filename).toBe("fiyat_listesi.pdf");
      expect(result.uploaderId).toBe("user-1");
      expect(mockDocRepo.create).toHaveBeenCalled();
    });
  });
});

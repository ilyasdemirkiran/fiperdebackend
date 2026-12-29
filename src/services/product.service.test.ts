import { describe, expect, it, mock, beforeEach, spyOn } from "bun:test";
import { ProductService } from "./product.service";
import { AppError } from "@/middleware/error-handler";
import type { ProductRepository } from "@/repositories/product.repository";
import type { VendorRepository } from "@/repositories/vendor.repository";
import type { VendorPriceRateRepository } from "@/repositories/vendor-price-rate.repository";
import type { Product } from "@/types/vendor/product/product";
import type { Vendor } from "@/types/vendor/vendor";
import { ObjectId } from "mongodb";
import { Timestamp } from "firebase-admin/firestore";
import { logger } from "@/utils/logger";

describe("ProductService Unit Tests", () => {
  let productService: ProductService;
  let mockProductRepo: Partial<ProductRepository>;
  let mockVendorRepo: Partial<VendorRepository>;
  let mockPriceRateRepo: Partial<VendorPriceRateRepository>;

  const companyId = "comp-1";
  const productId = "507f1f77bcf86cd799439011";
  const vendorId = "507f191e810c19729de860ea";
  let assertCategory: ReturnType<typeof mock>;

  beforeEach(() => {
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "error").mockImplementation(() => {});
    spyOn(logger, "warn").mockImplementation(() => {});

    mockProductRepo = {
      findEnrichedAll: mock(),
      findAll: mock(),
      findAllForList: mock(),
      findByVendorIdForList: mock(),
      findEnrichedById: mock(),
      findByVendorId: mock(),
      create: mock(),
      update: mock(),
      delete: mock(),
      findById: mock(),
    };

    mockVendorRepo = {
      findAll: mock(),
      findById: mock(),
      findSupplierManagedIds: mock(async () => new Set<string>()),
    };

    mockPriceRateRepo = {
      findByVendorIds: mock(),
      findAll: mock(),
    };

    assertCategory = mock(async () => {});
    productService = new ProductService(
      mockProductRepo as ProductRepository,
      mockVendorRepo as VendorRepository,
      mockPriceRateRepo as VendorPriceRateRepository,
      { assertExists: assertCategory },
      { list: async () => [], listByProduct: async () => new Map() }
    );
  });

  describe("product group", () => {
    beforeEach(() => {
      (mockProductRepo.findById as any).mockResolvedValue({ _id: productId, name: "Eski" });
      (mockProductRepo.update as any).mockImplementation(async (_id: string, u: any) => u);
      (mockProductRepo.create as any).mockImplementation(async (p: any) => p);
    });

    it("lists the group only on products that have one", async () => {
      const row = { _id: "1", name: "A", code: "A1", price: 10, currency: "TRY" };
      (mockProductRepo.findAllForList as any).mockResolvedValue([{ ...row, categoryId: "tul" }, row]);
      (mockPriceRateRepo.findAll as any).mockResolvedValue([]);
      const [grouped, ungrouped] = await productService.listAllProductsForCompany(companyId);
      expect(grouped!.categoryId).toBe("tul");
      expect(ungrouped).not.toHaveProperty("categoryId");
    });

    it("saves the group with a new product", async () => {
      const created = await productService.createProduct(companyId, { name: "Tül", code: "T1", price: 5, currency: "TRY", categoryId: "tul" });
      expect(created.categoryId).toBe("tul");
      expect(assertCategory).toHaveBeenCalledWith(companyId, "tul");
    });

    it("sets, clears or leaves the group on update", async () => {
      await productService.updateProduct(companyId, productId, { categoryId: "stor" });
      expect(mockProductRepo.update).toHaveBeenLastCalledWith(productId, expect.objectContaining({ categoryId: "stor" }), companyId, []);

      await productService.updateProduct(companyId, productId, { categoryId: null });
      expect((mockProductRepo.update as any).mock.lastCall[1]).not.toHaveProperty("categoryId");
      expect((mockProductRepo.update as any).mock.lastCall[3]).toEqual(["categoryId"]);

      // Grubu bilmeyen eski uygulama alanı göndermez: grup silinmez
      await productService.updateProduct(companyId, productId, { name: "Yeni" });
      expect((mockProductRepo.update as any).mock.lastCall[1]).not.toHaveProperty("categoryId");
      expect((mockProductRepo.update as any).mock.lastCall[3]).toEqual([]);
    });
  });

  describe("listProductsForCompany & Price Rates", () => {
    it("should return empty list if no products exist", async () => {
      (mockProductRepo.findEnrichedAll as any).mockResolvedValue([]);
      (mockVendorRepo.findAll as any).mockResolvedValue([]);

      const result = await productService.listProductsForCompany(companyId);
      expect(result).toEqual([]);
    });

    it("should calculate priceWithRate correctly using vendor price rates", async () => {
      const vendorObjectId = new ObjectId(vendorId);
      const mockProducts: Product[] = [
        {
          _id: new ObjectId(),
          name: "Kadife Perde",
          code: "KD-01",
          price: 1000,
          currency: "TRY",
          vendorId: vendorObjectId,
          createdAt: Timestamp.now(),
        },
      ];

      const mockVendors: Vendor[] = [
        {
          _id: vendorObjectId,
          name: "Taç",
          createdAt: Timestamp.now(),
        },
      ];

      (mockProductRepo.findEnrichedAll as any).mockResolvedValue(mockProducts);
      (mockVendorRepo.findAll as any).mockResolvedValue(mockVendors);
      // Rate is 25% (vendor price rate)
      (mockPriceRateRepo.findByVendorIds as any).mockResolvedValue([
        { vendorId: vendorObjectId, rate: 25 },
      ]);

      const result = await productService.listProductsForCompany(companyId);

      expect(result.length).toBe(1);
      // 1000 * (1 + 25/100) = 1250
      expect((result[0] as any).priceWithRate).toBe(1250);
    });
  });

  describe("sale price and VAT", () => {
    beforeEach(() => {
      (mockProductRepo.findById as any).mockResolvedValue({ _id: productId, name: "Eski" });
      (mockProductRepo.update as any).mockImplementation(async (_id: string, u: any) => u);
      (mockProductRepo.create as any).mockImplementation(async (p: any) => p);
    });

    it("lists the sale price and VAT only on products that have them, a 0% VAT included", async () => {
      const row = { _id: "1", name: "A", code: "A1", price: 10, currency: "TRY" };
      (mockProductRepo.findAllForList as any).mockResolvedValue([{ ...row, salePrice: 18, vatRate: 0 }, { ...row, salePrice: null }]);
      (mockPriceRateRepo.findAll as any).mockResolvedValue([]);
      const [priced, plain] = await productService.listAllProductsForCompany(companyId);
      expect(priced).toMatchObject({ salePrice: 18, vatRate: 0 });
      expect(plain).not.toHaveProperty("salePrice");
      expect(plain).not.toHaveProperty("vatRate");
    });

    it("saves them with a new product and skips empty ones", async () => {
      const created = await productService.createProduct(companyId, { name: "Tül", code: "T1", price: 5, currency: "TRY", salePrice: 9, vatRate: 10 });
      expect(created).toMatchObject({ price: 5, salePrice: 9, vatRate: 10 });
      const plain = await productService.createProduct(companyId, { name: "Tül", code: "T2", price: 5, currency: "TRY", salePrice: null, vatRate: null });
      expect(plain).not.toHaveProperty("salePrice");
      expect(plain).not.toHaveProperty("vatRate");
    });

    it("sets, clears or leaves them on update", async () => {
      await productService.updateProduct(companyId, productId, { salePrice: 12, vatRate: 0 });
      expect(mockProductRepo.update).toHaveBeenLastCalledWith(productId, expect.objectContaining({ salePrice: 12, vatRate: 0 }), companyId, []);

      await productService.updateProduct(companyId, productId, { salePrice: null, vatRate: null });
      expect((mockProductRepo.update as any).mock.lastCall[1]).not.toHaveProperty("salePrice");
      expect((mockProductRepo.update as any).mock.lastCall[3]).toEqual(["salePrice", "vatRate"]);

      // Bu alanları bilmeyen eski uygulama ve tablodaki satır içi düzenleme göndermez: silinmez
      await productService.updateProduct(companyId, productId, { name: "Yeni", price: 7 });
      expect((mockProductRepo.update as any).mock.lastCall[1]).not.toHaveProperty("vatRate");
      expect((mockProductRepo.update as any).mock.lastCall[3]).toEqual([]);
    });
  });

  describe("optional product code", () => {
    beforeEach(() => {
      (mockProductRepo.findById as any).mockResolvedValue({ _id: productId, name: "Eski" });
      (mockProductRepo.update as any).mockImplementation(async (_id: string, u: any) => u);
      (mockProductRepo.create as any).mockImplementation(async (p: any) => p);
    });

    it("saves a product without a code and keeps the field out of the record", async () => {
      for (const code of [undefined, null, ""]) {
        const created = await productService.createProduct(companyId, { name: "Tül", code, price: 5, currency: "TRY" });
        expect(created).not.toHaveProperty("code");
      }
      expect(await productService.createProduct(companyId, { name: "Tül", code: "T1", price: 5, currency: "TRY" })).toMatchObject({ code: "T1" });
    });

    it("sets, clears or leaves the code on update", async () => {
      await productService.updateProduct(companyId, productId, { code: "K2" });
      expect(mockProductRepo.update).toHaveBeenLastCalledWith(productId, expect.objectContaining({ code: "K2" }), companyId, []);

      await productService.updateProduct(companyId, productId, { code: null });
      expect((mockProductRepo.update as any).mock.lastCall[1]).not.toHaveProperty("code");
      expect((mockProductRepo.update as any).mock.lastCall[3]).toEqual(["code"]);

      await productService.updateProduct(companyId, productId, { name: "Yeni" });
      expect((mockProductRepo.update as any).mock.lastCall[3]).toEqual([]);
    });
  });

  describe("clearing the vendor and the description on update", () => {
    beforeEach(() => {
      (mockProductRepo.findById as any).mockResolvedValue({ _id: productId, name: "Eski" });
      (mockProductRepo.update as any).mockImplementation(async (_id: string, u: any) => u);
    });
    const lastCall = () => (mockProductRepo.update as any).mock.lastCall;

    it("removes them when null or empty is sent", async () => {
      await productService.updateProduct(companyId, productId, { vendorId: null, description: null });
      expect(lastCall()[1]).not.toHaveProperty("vendorId");
      expect(lastCall()[1]).not.toHaveProperty("description");
      expect(lastCall()[3]).toEqual(["description", "vendorId", "vendorName"]);

      await productService.updateProduct(companyId, productId, { vendorId: "", description: "" });
      expect(lastCall()[3]).toEqual(["description", "vendorId", "vendorName"]);
    });

    it("leaves them alone when they are not sent (older app versions)", async () => {
      await productService.updateProduct(companyId, productId, { name: "Yeni" });
      expect(lastCall()[1]).not.toHaveProperty("vendorId");
      expect(lastCall()[1]).not.toHaveProperty("description");
      expect(lastCall()[3]).toEqual([]);
    });

    it("saves a new description", async () => {
      await productService.updateProduct(companyId, productId, { description: "Kırışmaz" });
      expect(lastCall()[1]).toMatchObject({ description: "Kırışmaz" });
      expect(lastCall()[3]).toEqual([]);
    });
  });

  describe("list endpoints (compact rows)", () => {
    const vendorObjectId = new ObjectId(vendorId);
    const otherVendorId = new ObjectId();

    it("listAllProductsForCompany reads rates once and writes only list fields", async () => {
      const withRate = { _id: new ObjectId(), name: "Kadife", code: "KD-01", price: 1000, currency: "TRY", vendorId: vendorObjectId, description: "Yıkanabilir" };
      const noRate = { _id: new ObjectId(), name: "Tül", code: "TL-01", price: 12.5, currency: "USD", vendorId: otherVendorId, description: null };
      const noVendor = { _id: new ObjectId(), name: "Korniş", code: "KR-01", price: 300, currency: "TRY" };
      (mockProductRepo.findAllForList as any).mockResolvedValue([withRate, noRate, noVendor]);
      (mockPriceRateRepo.findAll as any).mockResolvedValue([{ vendorId: vendorObjectId, rate: 25 }]);

      const result = await productService.listAllProductsForCompany(companyId);

      expect(mockProductRepo.findAllForList).toHaveBeenCalledWith(companyId);
      expect(mockPriceRateRepo.findAll).toHaveBeenCalledWith(companyId);
      expect(mockVendorRepo.findAll).not.toHaveBeenCalled();
      expect(result).toEqual([
        { _id: withRate._id, name: "Kadife", code: "KD-01", price: 1000, currency: "TRY", vendorId: vendorObjectId, description: "Yıkanabilir", priceWithRate: 1250 },
        // Oran yok → priceWithRate yazılmaz; null açıklama yazılmaz
        { _id: noRate._id, name: "Tül", code: "TL-01", price: 12.5, currency: "USD", vendorId: otherVendorId },
        { _id: noVendor._id, name: "Korniş", code: "KR-01", price: 300, currency: "TRY" },
      ]);
    });

    it("keeps priceWithRate when rounding changes an unrated price (client sees the same number)", async () => {
      const row = { _id: new ObjectId(), name: "Stor", code: "ST-01", price: 10.005, currency: "TRY", vendorId: otherVendorId };
      (mockProductRepo.findAllForList as any).mockResolvedValue([row]);
      (mockPriceRateRepo.findAll as any).mockResolvedValue([]);

      const [item] = await productService.listAllProductsForCompany(companyId);

      expect(item!.priceWithRate).toBe(parseFloat((10.005).toFixed(2)));
    });

    it("listProductsByVendor applies the vendor rate to compact rows", async () => {
      const row = { _id: new ObjectId(), name: "Kadife", code: "KD-01", price: 200, currency: "EUR", vendorId: vendorObjectId, createdAt: Timestamp.now() };
      (mockProductRepo.findByVendorIdForList as any).mockResolvedValue([row]);
      (mockPriceRateRepo.findByVendorIds as any).mockResolvedValue([{ vendorId: vendorObjectId, rate: 10 }]);

      const result = await productService.listProductsByVendor(companyId, vendorId);

      expect(mockProductRepo.findByVendorIdForList).toHaveBeenCalledWith(vendorId, companyId);
      expect(result).toEqual([
        { _id: row._id, name: "Kadife", code: "KD-01", price: 200, currency: "EUR", vendorId: vendorObjectId, priceWithRate: 220 },
      ]);
    });

    it("listProductsByVendor skips the rate lookup for an empty vendor", async () => {
      (mockProductRepo.findByVendorIdForList as any).mockResolvedValue([]);

      expect(await productService.listProductsByVendor(companyId, vendorId)).toEqual([]);
      expect(mockPriceRateRepo.findByVendorIds).not.toHaveBeenCalled();
    });
  });

  describe("createProduct", () => {
    it("should create product without vendorId successfully", async () => {
      const productToCreate = {
        name: "Stor Perde",
        code: "ST-01",
        price: 500,
        currency: "TRY" as const,
      };

      (mockProductRepo.create as any).mockImplementation((data: any) =>
        Promise.resolve({ ...data, _id: new ObjectId() })
      );

      const result = await productService.createProduct(companyId, productToCreate);

      expect(mockProductRepo.create).toHaveBeenCalled();
      expect(result.name).toBe("Stor Perde");
      expect(result.vendorName).toBeUndefined();
    });

    it("should throw AppError(404) if vendorId is specified but vendor does not exist", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue(null);

      expect(
        productService.createProduct(companyId, {
          name: "Stor Perde",
          code: "ST-01",
          price: 500,
          currency: "TRY",
          vendorId: "non-existent-vendor",
        })
      ).rejects.toThrow(new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND"));
      expect(mockProductRepo.create).not.toHaveBeenCalled();
    });

    it("should set vendorName when vendor exists and create product", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(vendorId),
        name: "Zorlu Tekstil",
      });
      (mockProductRepo.create as any).mockImplementation((data: any) =>
        Promise.resolve({ ...data, _id: new ObjectId() })
      );

      const result = await productService.createProduct(companyId, {
        name: "Zebra Perde",
        code: "ZB-01",
        price: 750,
        currency: "TRY",
        vendorId,
      });

      expect(result.vendorName).toBe("Zorlu Tekstil");
    });
  });

  describe("getProduct", () => {
    it("should return product with calculated rate if product exists", async () => {
      const vendorObjectId = new ObjectId(vendorId);
      const mockProduct: Product = {
        _id: new ObjectId(productId),
        name: "Blackout Perde",
        code: "BO-01",
        price: 800,
        currency: "TRY",
        vendorId: vendorObjectId,
        createdAt: Timestamp.now(),
      };

      (mockProductRepo.findEnrichedById as any).mockResolvedValue(mockProduct);
      (mockPriceRateRepo.findByVendorIds as any).mockResolvedValue([
        { vendorId: vendorObjectId, rate: 10 },
      ]);

      const result = await productService.getProduct(companyId, productId);

      expect(result.name).toBe("Blackout Perde");
      // 800 * 1.10 = 880
      expect((result as any).priceWithRate).toBe(880);
    });

    it("should throw AppError(404) if product is not found", async () => {
      (mockProductRepo.findEnrichedById as any).mockResolvedValue(null);

      expect(productService.getProduct(companyId, "missing-id")).rejects.toThrow(
        new AppError(404, "Product not found", "PRODUCT_NOT_FOUND")
      );
    });
  });

  describe("updateProduct", () => {
    it("should throw AppError(404) if product to update does not exist", async () => {
      (mockProductRepo.findById as any).mockResolvedValue(null);

      expect(
        productService.updateProduct(companyId, "missing", { name: "Yeni" })
      ).rejects.toThrow(new AppError(404, "Product not found", "PRODUCT_NOT_FOUND"));
    });

    it("should throw AppError(404) if updated vendorId does not exist", async () => {
      (mockProductRepo.findById as any).mockResolvedValue({ _id: productId, name: "Eski" });
      (mockVendorRepo.findById as any).mockResolvedValue(null);

      expect(
        productService.updateProduct(companyId, productId, { vendorId: "missing-vendor" })
      ).rejects.toThrow(new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND"));
    });

    it("should successfully update product and return updated entity", async () => {
      (mockProductRepo.findById as any).mockResolvedValue({ _id: productId, name: "Eski" });
      (mockProductRepo.update as any).mockResolvedValue({
        _id: new ObjectId(productId),
        name: "Güncel Perde",
        price: 1200,
      });

      const result = await productService.updateProduct(companyId, productId, {
        name: "Güncel Perde",
        price: 1200,
      });

      expect(result.name).toBe("Güncel Perde");
      expect(result.price).toBe(1200);
    });
  });

  describe("deleteProduct", () => {
    it("should throw AppError(404) if product does not exist", async () => {
      (mockProductRepo.findById as any).mockResolvedValue(null);

      expect(productService.deleteProduct(companyId, "missing")).rejects.toThrow(
        new AppError(404, "Product not found", "PRODUCT_NOT_FOUND")
      );
    });

    it("should delete product successfully", async () => {
      (mockProductRepo.findById as any).mockResolvedValue({ _id: productId, name: "Eski" });
      (mockProductRepo.delete as any).mockResolvedValue(true);

      await expect(productService.deleteProduct(companyId, productId)).resolves.toBeUndefined();
      expect(mockProductRepo.delete).toHaveBeenCalledWith(productId, companyId);
    });
  });

  describe("products managed by a supplier company", () => {
    const current = { _id: productId, name: "Tül", code: "T1", price: 12, currency: "TRY", vendorId: new ObjectId(vendorId), sourceProductId: "m1" };

    beforeEach(() => {
      (mockProductRepo.findById as any).mockResolvedValue(current);
      (mockProductRepo.update as any).mockImplementation(async (_id: string, u: any) => u);
      (mockProductRepo.delete as any).mockResolvedValue(true);
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: new ObjectId(vendorId), name: "Kumaş", supplierLink: "active" });
    });

    it("rejects a change to every shared field and the deletion", async () => {
      for (const change of [{ name: "X" }, { code: null }, { price: 1 }, { currency: "USD" as const }, { description: "x" }, { vendorId: null }, { categoryId: "stor" }]) {
        await expect(productService.updateProduct(companyId, productId, change)).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
      }
      await expect(productService.deleteProduct(companyId, productId)).rejects.toMatchObject({ statusCode: 403 });
      expect(mockProductRepo.update).not.toHaveBeenCalled();
      expect(mockProductRepo.delete).not.toHaveBeenCalled();
    });

    it("saves the dealer's own fields, also when an old app sends the unchanged shared ones", async () => {
      await productService.updateProduct(companyId, productId, {
        name: "Tül", code: "T1", price: 12, currency: "TRY", vendorId, description: null, salePrice: 20, vatRate: 10,
      });
      expect((mockProductRepo.update as any).mock.calls[0][1]).toMatchObject({ salePrice: 20, vatRate: 10 });
    });

    it("unlocks when the connection ended, and for products the dealer added", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: new ObjectId(vendorId), name: "Kumaş", supplierLink: "ended" });
      await productService.updateProduct(companyId, productId, { price: 5 });
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: new ObjectId(vendorId), name: "Kumaş", supplierLink: "active" });
      (mockProductRepo.findById as any).mockResolvedValue({ ...current, sourceProductId: undefined });
      await productService.updateProduct(companyId, productId, { price: 6 });
      await productService.deleteProduct(companyId, productId);
      expect(mockProductRepo.update).toHaveBeenCalledTimes(2);
    });

    it("rejects adding a product to the supplier's list or moving one into it", async () => {
      const input = { name: "Yeni", price: 1, currency: "TRY" as const, vendorId };
      for (const supplierLink of ["active", "own"]) {
        (mockVendorRepo.findById as any).mockResolvedValue({ _id: new ObjectId(vendorId), name: "Kumaş", supplierLink });
        await expect(productService.createProduct(companyId, input)).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
        for (const from of [undefined, new ObjectId()]) {
          (mockProductRepo.findById as any).mockResolvedValue({ ...current, sourceProductId: undefined, vendorId: from });
          await expect(productService.updateProduct(companyId, productId, { vendorId })).rejects.toMatchObject({ statusCode: 403, code: "SUPPLIER_MANAGED" });
        }
      }
      expect(mockProductRepo.create).not.toHaveBeenCalled();
      expect(mockProductRepo.update).not.toHaveBeenCalled();
    });

    it("accepts products again when the connection ended", async () => {
      (mockVendorRepo.findById as any).mockResolvedValue({ _id: new ObjectId(vendorId), name: "Kumaş", supplierLink: "ended" });
      await productService.createProduct(companyId, { name: "Yeni", price: 1, currency: "TRY", vendorId });
      expect(mockProductRepo.create).toHaveBeenCalledTimes(1);
    });

    it("lets an old app resend the unchanged vendor of the dealer's own product", async () => {
      (mockProductRepo.findById as any).mockResolvedValue({ ...current, sourceProductId: undefined });
      await productService.updateProduct(companyId, productId, { price: 6, vendorId });
      expect(mockProductRepo.update).toHaveBeenCalledTimes(1);
    });

    it("marks them locked in lists and never returns the source id", async () => {
      mockVendorRepo.findSupplierManagedIds = mock(async () => new Set([vendorId]));
      (mockProductRepo.findAllForList as any).mockResolvedValue([current, { ...current, sourceProductId: undefined }]);
      (mockPriceRateRepo.findAll as any).mockResolvedValue([]);
      const [linked, own] = await productService.listAllProductsForCompany(companyId);
      expect(linked!.locked).toBe(true);
      expect(linked).not.toHaveProperty("sourceProductId");
      expect(own).not.toHaveProperty("locked");
    });
  });
});

import { describe, expect, it, mock, beforeEach, spyOn } from "bun:test";
import { QuoteService } from "./quote.service";
import { AppError } from "@/middleware/error-handler";
import type { QuoteRepository } from "@/repositories/quote.repository";
import type { ProductRepository } from "@/repositories/product.repository";
import type { CustomerService } from "@/services/customer.service";
import type { QuoteItemLabelRepository } from "@/repositories/quote-item-label.repository";
import type { Quote } from "@/types/quotes/quote";
import { ObjectId } from "mongodb";
import { Timestamp } from "firebase-admin/firestore";
import { logger } from "@/utils/logger";

describe("QuoteService Unit Tests", () => {
  let quoteService: QuoteService;
  let mockQuoteRepo: Partial<QuoteRepository>;
  let mockProductRepo: Partial<ProductRepository>;
  let mockCustomerService: Partial<CustomerService>;
  let mockLabelRepo: Partial<QuoteItemLabelRepository>;

  const companyId = "comp-1";
  const quoteId = "quote-1";
  let listCategories: ReturnType<typeof mock>;
  let findVendor: ReturnType<typeof mock>;
  let findCompany: ReturnType<typeof mock>;

  beforeEach(() => {
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "error").mockImplementation(() => {});
    spyOn(logger, "warn").mockImplementation(() => {});

    mockQuoteRepo = {
      getNextQuoteNumber: mock(),
      create: mock(),
      findById: mock(),
      findAll: mock(),
      update: mock(),
      delete: mock(),
    };

    mockProductRepo = {
      findById: mock(),
    };

    mockCustomerService = {
      getCustomer: mock(),
      createCustomer: mock(),
    };

    mockLabelRepo = {
      create: mock(),
      findAll: mock(),
      update: mock(),
      delete: mock(),
    };

    listCategories = mock(async () => [
      { id: "tul", name: "Tül", system: true, unit: "pleat", pleat: 2.5, hidden: false },
      { id: "aksesuar", name: "Aksesuar", system: true, unit: "piece", hidden: false },
      { id: "stor", name: "Stor", system: true, unit: "m2", minWidth: 100, minHeight: 200, hidden: false },
      { id: "hali", name: "Halı", system: false, unit: "m2", hidden: false },
      { id: "jaluzi", name: "Jaluzi", system: true, unit: "m2", minArea: 1, hidden: false },
    ]);
    findVendor = mock(async () => null);
    findCompany = mock(async () => ({ _id: companyId, name: "Firma" }));
    quoteService = new QuoteService(
      mockQuoteRepo as QuoteRepository,
      mockProductRepo as ProductRepository,
      mockCustomerService as CustomerService,
      mockLabelRepo as QuoteItemLabelRepository,
      { list: listCategories },
      { findById: findVendor as any },
      { findById: findCompany as any }
    );
  });

  describe("VAT and sale price from the product", () => {
    const vendorA = new ObjectId();
    const vendorB = new ObjectId();
    const products: Record<string, object> = {
      own: { name: "Kendi KDV'si", price: 100, salePrice: 150, vatRate: 10, vendorId: vendorA },
      zero: { name: "KDV'siz", price: 100, vatRate: 0, vendorId: vendorA },
      fromVendor: { name: "Tedarikçiden", price: 100, vendorId: vendorA },
      fromVendor2: { name: "Tedarikçiden 2", price: 200, vendorId: vendorA },
      noVendorVat: { name: "KDV yok", price: 100, vendorId: vendorB },
      standalone: { name: "Bağımsız", price: 100 },
    };
    const addAll = async (items: { productId: string; customPrice?: number; vatRate?: number }[]) => {
      (mockQuoteRepo.findById as any).mockResolvedValue({
        _id: quoteId, status: "draft", currency: "TRY", conversions: { TRY: 1, USD: 35, EUR: 38 }, rooms: [{ id: "r1", name: "Salon", items: [] }], discountPercent: 0,
      });
      (mockQuoteRepo.update as any).mockImplementation((_c: string, _i: string, u: any) => Promise.resolve(u));
      (mockProductRepo.findById as any).mockImplementation(async (id: string) => ({ _id: new ObjectId(), currency: "TRY", ...products[id] }));
      findVendor.mockImplementation(async (id: string) => (id === String(vendorA) ? { _id: vendorA, name: "A", vatRate: 20 } : { _id: vendorB, name: "B" }));
      await quoteService.addItemsToRoom(companyId, quoteId, "r1", items.map((i) => ({ quantity: 1, ...i })));
      return (mockQuoteRepo.update as any).mock.calls[0][2].rooms[0].items as any[];
    };

    it("takes the product's VAT, else its vendor's, and asks for each vendor once", async () => {
      const [own, zero, fromVendor, fromVendor2, noVendorVat, standalone] = await addAll(
        ["own", "zero", "fromVendor", "fromVendor2", "noVendorVat", "standalone"].map((productId) => ({ productId }))
      );
      expect(own).toMatchObject({ vatRate: 10, unitPrice: 150, vatAmount: 15 });
      // %0 ürünün kendi KDV'sidir, tedarikçinin %20'si geçmez
      expect(zero).toMatchObject({ vatRate: 0, vatAmount: 0 });
      expect(fromVendor).toMatchObject({ vatRate: 20, vatAmount: 20 });
      expect(fromVendor2).toMatchObject({ vatRate: 20, vatAmount: 40 });
      expect(noVendorVat.vatRate).toBeUndefined();
      expect(standalone.vatRate).toBeUndefined();
      expect(findVendor).toHaveBeenCalledTimes(2);
    });

    it("falls back to the company's default VAT last, reading the company once", async () => {
      findCompany.mockImplementation(async () => ({ _id: companyId, name: "Firma", defaultVatRate: 10 }));
      const [zero, fromVendor, noVendorVat, standalone] = await addAll(
        ["zero", "fromVendor", "noVendorVat", "standalone"].map((productId) => ({ productId }))
      );
      // Ürünün %0'ı ve tedarikçinin %20'si varsayılanın önündedir
      expect(zero!.vatRate).toBe(0);
      expect(fromVendor!.vatRate).toBe(20);
      expect(noVendorVat).toMatchObject({ vatRate: 10, vatAmount: 10 });
      expect(standalone!.vatRate).toBe(10);
      expect(findCompany).toHaveBeenCalledTimes(1);
    });

    it("lets the VAT typed for the whole selection win and skips the vendor lookup", async () => {
      const [own, fromVendor] = await addAll([{ productId: "own", vatRate: 1 }, { productId: "fromVendor", vatRate: 1 }]);
      expect(own!.vatRate).toBe(1);
      expect(fromVendor!.vatRate).toBe(1);
      expect(findVendor).not.toHaveBeenCalled();
    });

    it("uses the price the app sends, else the sale price, else the purchase price", async () => {
      const [custom, sale, purchase] = await addAll([{ productId: "own", customPrice: 120 }, { productId: "own" }, { productId: "fromVendor" }]);
      expect(custom!.unitPrice).toBe(120);
      expect(sale!.unitPrice).toBe(150);
      expect(purchase!.unitPrice).toBe(100);
    });
  });

  describe("Unit from the product group", () => {
    const item = (rooms: any) => rooms[0].items[0];
    const quoteWith = (items: any[]) => ({
      _id: quoteId, status: "draft", currency: "TRY", conversions: { TRY: 1, USD: 35, EUR: 38 }, rooms: [{ id: "r1", name: "Salon", items }], discountPercent: 0,
    });
    const add = async (product: object) => {
      (mockQuoteRepo.findById as any).mockResolvedValue(quoteWith([]));
      (mockQuoteRepo.update as any).mockImplementation((_c: string, _i: string, u: any) => Promise.resolve(u));
      (mockProductRepo.findById as any).mockResolvedValue({ _id: new ObjectId(), name: "Ürün", price: 100, currency: "TRY", ...product });
      await quoteService.addItemsToRoom(companyId, quoteId, "r1", [{ productId: "507f1f77bcf86cd799439011", quantity: 1 }]);
      return item((mockQuoteRepo.update as any).mock.calls[0][2].rooms);
    };

    it("opens the row with the group's unit without changing the price", async () => {
      const added = await add({ categoryId: "tul" });
      expect(added.unitHint).toEqual({ unit: "pleat", pleat: 2.5 });
      expect(added).not.toHaveProperty("measure");
      expect(added.totalPrice).toBe(100);
    });

    it("gives no hint for piece groups, unknown groups and ungrouped products", async () => {
      expect(await add({ categoryId: "aksesuar" })).not.toHaveProperty("unitHint");
      (mockQuoteRepo.update as any).mockClear();
      expect(await add({ categoryId: "silinmis" })).not.toHaveProperty("unitHint");
      (mockQuoteRepo.update as any).mockClear();
      listCategories.mockClear();
      expect(await add({})).not.toHaveProperty("unitHint");
      expect(listCategories).not.toHaveBeenCalled();
    });

    it("drops the hint once the user enters a measure or picks pieces, keeps it on other edits", async () => {
      const base = { id: "i1", name: "Tül", quantity: 1, unitPrice: 100, originalCurrency: "TRY", convertedUnitPrice: 100, totalPrice: 100, unitHint: { unit: "pleat", pleat: 2.5 } };
      const edit = async (updates: any) => {
        (mockQuoteRepo.update as any).mockReset();
        (mockQuoteRepo.findById as any).mockResolvedValue(quoteWith([{ ...base }]));
        (mockQuoteRepo.update as any).mockImplementation((_c: string, _i: string, u: any) => Promise.resolve(u));
        await quoteService.updateItem(companyId, quoteId, "r1", "i1", updates);
        return item((mockQuoteRepo.update as any).mock.calls[0][2].rooms);
      };
      expect(await edit({ measure: { unit: "pleat", width: 200, pleat: 2.5, count: 1 } })).not.toHaveProperty("unitHint");
      expect(await edit({ measure: null })).not.toHaveProperty("unitHint");
      expect((await edit({ customPrice: 90 })).unitHint).toEqual(base.unitHint as any);
    });

    it("copies the group's minimum size to the row, without changing the price yet", async () => {
      const added = await add({ categoryId: "stor" });
      expect(added.minSize).toEqual({ width: 100, height: 200 });
      expect(added).toMatchObject({ quantity: 1, totalPrice: 100 });
      (mockQuoteRepo.update as any).mockClear();
      expect((await add({ categoryId: "jaluzi" })).minSize).toEqual({ area: 1 });
      for (const categoryId of ["hali", "tul", undefined]) {
        (mockQuoteRepo.update as any).mockClear();
        expect(await add({ categoryId })).not.toHaveProperty("minSize");
      }
    });

    it("bills a small blind by its row's minimum; rows without one stay as measured", async () => {
      const base = { id: "i1", name: "Stor", quantity: 1, unitPrice: 100, originalCurrency: "TRY", convertedUnitPrice: 100, totalPrice: 100 };
      const edit = async (row: object, updates: any) => {
        (mockQuoteRepo.update as any).mockReset();
        (mockQuoteRepo.findById as any).mockResolvedValue(quoteWith([{ ...base, ...row }]));
        (mockQuoteRepo.update as any).mockImplementation((_c: string, _i: string, u: any) => Promise.resolve(u));
        await quoteService.updateItem(companyId, quoteId, "r1", "i1", updates);
        return item((mockQuoteRepo.update as any).mock.calls[0][2].rooms);
      };
      const measure = { unit: "m2", width: 80, height: 260, count: 1 };
      const minSize = { width: 100, height: 200 };

      // Girilen ölçü olduğu gibi saklanır, yalnızca faturalanan miktar büyür
      expect(await edit({ minSize }, { measure })).toMatchObject({ measure, quantity: 2.6, totalPrice: 260, minSize });
      expect(await edit({}, { measure })).toMatchObject({ measure, quantity: 2.08, totalPrice: 208 });
      // Ölçüsüz düzenleme eski miktarı korur
      expect(await edit({ measure, quantity: 2.08 }, { customPrice: 50 })).toMatchObject({ quantity: 2.08, totalPrice: 104 });
      // Alan sınırı yalnızca toplamı tamamlar: ince uzun perde ölçüldüğü gibi
      expect(await edit({ minSize: { area: 1 } }, { measure: { unit: "m2", width: 50, height: 300, count: 1 } })).toMatchObject({ quantity: 1.5 });
      expect(await edit({ minSize: { area: 1 } }, { measure: { unit: "m2", width: 50, height: 60, count: 1 } })).toMatchObject({ quantity: 1 });
      // Adede dönüp yeniden ölçü girince minimum hâlâ geçerli
      expect(await edit({ minSize, measure, quantity: 2.6 }, { measure: null })).toMatchObject({ quantity: 1, minSize });
    });
  });

  describe("createQuote", () => {
    it("should successfully generate next quote number and create draft quote", async () => {
      (mockQuoteRepo.getNextQuoteNumber as any).mockResolvedValue("QT-2026-0001");
      (mockQuoteRepo.create as any).mockImplementation((_cid: string, q: Quote) => Promise.resolve(q));

      const conversions = { TRY: 1, USD: 35, EUR: 38 };
      const result = await quoteService.createQuote(
        companyId,
        "user-1",
        "Ahmet Demir",
        "TRY",
        conversions
      );

      expect(mockQuoteRepo.getNextQuoteNumber).toHaveBeenCalledWith(companyId);
      expect(result.quoteNumber).toBe("QT-2026-0001");
      expect(result.status).toBe("draft");
      expect(result.creatorId).toBe("user-1");
      expect(result.creatorName).toBe("Ahmet Demir");
      expect(result.currency).toBe("TRY");
      expect(result.rooms).toEqual([]);
      expect(result.total).toBe(0);
    });
  });

  describe("deleteQuote", () => {
    const validId = new ObjectId().toHexString();

    it("lets a company admin delete a quote", async () => {
      (mockQuoteRepo.delete as any).mockResolvedValue(true);
      await quoteService.deleteQuote(companyId, validId, "admin");
      expect(mockQuoteRepo.delete).toHaveBeenCalledWith(companyId, validId);
    });

    it("forbids a regular user from deleting quotes", async () => {
      await expect(quoteService.deleteQuote(companyId, validId, "user")).rejects.toThrow(
        new AppError(403, "Only company admins can delete quotes", "QUOTE_DELETE_FORBIDDEN")
      );
      expect(mockQuoteRepo.delete).not.toHaveBeenCalled();
    });

    it("returns 404 when the quote does not exist or the id is invalid", async () => {
      (mockQuoteRepo.delete as any).mockResolvedValue(false);
      await expect(quoteService.deleteQuote(companyId, validId, "admin")).rejects.toThrow(
        new AppError(404, "Quote not found", "QUOTE_NOT_FOUND")
      );
      await expect(quoteService.deleteQuote(companyId, "not-an-id", "admin")).rejects.toThrow(
        new AppError(404, "Quote not found", "QUOTE_NOT_FOUND")
      );
    });
  });

  describe("getQuote & Status Restrictions (ensureEditable)", () => {
    it("should throw AppError(404) if quote is not found", async () => {
      (mockQuoteRepo.findById as any).mockResolvedValue(null);

      expect(quoteService.getQuote(companyId, "non-existent")).rejects.toThrow(
        new AppError(404, "Quote not found", "QUOTE_NOT_FOUND")
      );
    });

    it("should prevent modification if quote is approved or denied", async () => {
      const approvedQuote: Quote = {
        _id: new ObjectId(),
        companyId,
        quoteNumber: "QT-2026-0001",
        creatorId: "user-1",
        currency: "TRY",
        conversions: { TRY: 1, USD: 35, EUR: 38 },
        rooms: [],
        status: "approved",
        total: 1000,
        discountPercent: 0,
        totalAfterDiscount: 1000,
        createdAt: Timestamp.now(),
      };
      (mockQuoteRepo.findById as any).mockResolvedValue(approvedQuote);

      // Attempting to add a room to an approved quote
      expect(quoteService.addRoom(companyId, quoteId, "Salon")).rejects.toThrow(
        new AppError(400, "Approved or Denied quotes cannot be edited.", "READ_ONLY_ERROR")
      );
    });

    it("locks a quote while it waits for approval", async () => {
      const room = { id: "room-1", name: "Salon", items: [], total: 0, totalVat: 0, totalWithVat: 0 };
      const pendingQuote: Quote = {
        _id: new ObjectId(),
        companyId,
        quoteNumber: "QT-2026-0002",
        creatorId: "user-1",
        currency: "TRY",
        conversions: { TRY: 1, USD: 35, EUR: 38 },
        rooms: [room as any],
        status: "sent_for_approval",
        total: 1000,
        discountPercent: 0,
        totalAfterDiscount: 1000,
        createdAt: Timestamp.now(),
      };
      (mockQuoteRepo.findById as any).mockResolvedValue(pendingQuote);

      const attempts = [
        () => quoteService.addRoom(companyId, quoteId, "Mutfak"),
        () => quoteService.deleteRoom(companyId, quoteId, "room-1"),
        () => quoteService.updateRoomName(companyId, quoteId, "room-1", "Yatak Odası"),
        () => quoteService.updateQuoteConversions(companyId, quoteId, { USD: 1 }),
        () => quoteService.updateQuoteCurrency(companyId, quoteId, "USD"),
        () => quoteService.updateQuoteCustomer(companyId, quoteId, {}),
        () => quoteService.submitForApproval(companyId, quoteId),
      ];
      for (const attempt of attempts) {
        await expect(attempt()).rejects.toMatchObject({ statusCode: 400, code: "READ_ONLY_ERROR" });
      }
      expect(mockQuoteRepo.update).not.toHaveBeenCalled();
    });
  });

  describe("updateQuoteCustomer", () => {
    const baseQuote: Quote = {
      _id: new ObjectId(),
      companyId,
      quoteNumber: "QT-2026-0001",
      creatorId: "user-1",
      currency: "TRY",
      conversions: { TRY: 1, USD: 30, EUR: 35 },
      rooms: [],
      status: "draft",
      total: 0,
      discountPercent: 0,
      totalAfterDiscount: 0,
      createdAt: Timestamp.now(),
    };

    it("should update with existing customer if customerId provided", async () => {
      (mockQuoteRepo.findById as any).mockResolvedValue(baseQuote);
      (mockCustomerService.getCustomer as any).mockResolvedValue({
        _id: new ObjectId("507f1f77bcf86cd799439011"),
        name: "Merve",
        surname: "Kaya",
      });
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...baseQuote, ...updates })
      );

      const result = await quoteService.updateQuoteCustomer(companyId, quoteId, {
        customerId: "507f1f77bcf86cd799439011",
      });

      expect(mockCustomerService.getCustomer).toHaveBeenCalledWith(companyId, "507f1f77bcf86cd799439011");
      expect(result.customerName).toBe("Merve Kaya");
    });

    it("should create new customer if newCustomer payload provided", async () => {
      (mockQuoteRepo.findById as any).mockResolvedValue(baseQuote);
      const createdCustId = new ObjectId();
      (mockCustomerService.createCustomer as any).mockResolvedValue({
        _id: createdCustId,
        name: "Kemal",
        surname: "Can",
      });
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...baseQuote, ...updates })
      );

      const result = await quoteService.updateQuoteCustomer(companyId, quoteId, {
        newCustomer: { name: "Kemal", surname: "Can" },
      });

      expect(mockCustomerService.createCustomer).toHaveBeenCalled();
      expect(result.customerName).toBe("Kemal Can");
    });
  });

  describe("Currency and Conversion Calculations", () => {
    it("should update quote conversions and recalculate item and grand totals", async () => {
      const quoteWithItems: Quote = {
        _id: new ObjectId(),
        companyId,
        quoteNumber: "QT-2026-0001",
        creatorId: "user-1",
        currency: "TRY",
        conversions: { TRY: 1, USD: 30, EUR: 35 },
        rooms: [
          {
            id: "room-1",
            name: "Yatak Odası",
            items: [
              {
                id: "item-1",
                name: "İthal Perde",
                publicName: "",
                quantity: 2,
                unitPrice: 100, // 100 USD
                originalCurrency: "USD",
                convertedUnitPrice: 3000,
                discountAmount: 0,
                totalPrice: 6000,
              },
            ],
            total: 6000,
          },
        ],
        status: "draft",
        total: 6000,
        discountPercent: 10,
        totalAfterDiscount: 5400,
        createdAt: Timestamp.now(),
      };

      (mockQuoteRepo.findById as any).mockResolvedValue(quoteWithItems);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) => {
        Object.assign(quoteWithItems, updates);
        return Promise.resolve(quoteWithItems);
      });

      // USD rate increases from 30 to 40
      const result = await quoteService.updateQuoteConversions(companyId, quoteId, {
        USD: 40,
        EUR: 42,
      });

      // 2 qty * (100 * 40) = 8000 TRY
      expect(result.rooms[0]!.items[0]!.convertedUnitPrice).toBe(4000);
      expect(result.rooms[0]!.items[0]!.totalPrice).toBe(8000);
      expect(result.rooms[0]!.total).toBe(8000);
      expect(result.total).toBe(8000);
      // 10% discount: 8000 * 0.9 = 7200
      expect(result.totalAfterDiscount).toBe(7200);
    });
  });

  describe("Quote Item Discounts (Percentage & Amount)", () => {
    it("should correctly apply percentage discount to item", async () => {
      const quote: Quote = {
        _id: new ObjectId(),
        companyId,
        quoteNumber: "QT-2026-0001",
        creatorId: "user-1",
        currency: "TRY",
        conversions: { TRY: 1, USD: 30, EUR: 35 },
        rooms: [
          {
            id: "room-1",
            name: "Salon",
            items: [
              {
                id: "item-1",
                name: "Kumaş",
                publicName: "",
                quantity: 5,
                unitPrice: 200, // 200 TRY each = 1000 TRY raw
                originalCurrency: "TRY",
                convertedUnitPrice: 200,
                discountAmount: 0,
                totalPrice: 1000,
              },
            ],
            total: 1000,
          },
        ],
        status: "draft",
        total: 1000,
        discountPercent: 0,
        totalAfterDiscount: 1000,
        createdAt: Timestamp.now(),
      };

      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) => {
        Object.assign(quote, updates);
        return Promise.resolve(quote);
      });

      // Apply 20% discount on item
      const result = await quoteService.updateItem(companyId, quoteId, "room-1", "item-1", {
        discountType: "percentage",
        discountValue: 20,
      });

      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.discountType).toBe("percentage");
      expect(updatedItem.discountValue).toBe(20);
      expect(updatedItem.discountAmount).toBe(200); // 1000 * 0.20 = 200
      expect(updatedItem.totalPrice).toBe(800);      // 1000 - 200 = 800
      expect(result.rooms[0]!.total).toBe(800);
      expect(result.total).toBe(800);
    });

    it("should correctly apply amount (per-unit) discount in foreign currency", async () => {
      const quote: Quote = {
        _id: new ObjectId(),
        companyId,
        quoteNumber: "QT-2026-0001",
        creatorId: "user-1",
        currency: "TRY",
        conversions: { TRY: 1, USD: 30, EUR: 35 },
        rooms: [
          {
            id: "room-1",
            name: "Salon",
            items: [
              {
                id: "item-1",
                name: "Motorlu Mekanizma",
                publicName: "",
                quantity: 3,
                unitPrice: 100, // 100 USD each
                originalCurrency: "USD",
                convertedUnitPrice: 3000, // 3000 TRY each, rawTotal = 9000 TRY
                discountAmount: 0,
                totalPrice: 9000,
              },
            ],
            total: 9000,
          },
        ],
        status: "draft",
        total: 9000,
        discountPercent: 0,
        totalAfterDiscount: 9000,
        createdAt: Timestamp.now(),
      };

      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) => {
        Object.assign(quote, updates);
        return Promise.resolve(quote);
      });

      // Apply 10 USD per-unit discount: 10 USD * 30 TRY = 300 TRY per unit. 3 qty * 300 = 900 TRY discount
      const result = await quoteService.updateItem(companyId, quoteId, "room-1", "item-1", {
        discountType: "amount",
        discountValue: 10,
      });

      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.discountType).toBe("amount");
      expect(updatedItem.discountValue).toBe(10);
      expect(updatedItem.discountAmount).toBe(900); // 3 * (10 * 30) = 900
      expect(updatedItem.totalPrice).toBe(8100);     // 9000 - 900 = 8100
      expect(result.total).toBe(8100);
    });

    it("should clear discount when discountType is null or discountValue is 0", async () => {
      const quoteWithDiscount: Quote = {
        _id: new ObjectId(),
        companyId,
        quoteNumber: "QT-2026-0001",
        creatorId: "user-1",
        currency: "TRY",
        conversions: { TRY: 1, USD: 30, EUR: 35 },
        rooms: [
          {
            id: "room-1",
            name: "Salon",
            items: [
              {
                id: "item-1",
                name: "Perde",
                publicName: "",
                quantity: 2,
                unitPrice: 500,
                originalCurrency: "TRY",
                convertedUnitPrice: 500,
                discountType: "percentage",
                discountValue: 50,
                discountAmount: 500,
                totalPrice: 500,
              },
            ],
            total: 500,
          },
        ],
        status: "draft",
        total: 500,
        discountPercent: 0,
        totalAfterDiscount: 500,
        createdAt: Timestamp.now(),
      };

      (mockQuoteRepo.findById as any).mockResolvedValue(quoteWithDiscount);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) => {
        Object.assign(quoteWithDiscount, updates);
        return Promise.resolve(quoteWithDiscount);
      });

      const result = await quoteService.updateItem(companyId, quoteId, "room-1", "item-1", {
        discountType: null,
        discountValue: null,
      });

      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.discountType).toBeUndefined();
      expect(updatedItem.discountValue).toBeUndefined();
      expect(updatedItem.discountAmount).toBe(0);
      expect(updatedItem.totalPrice).toBe(1000);
      expect(result.total).toBe(1000);
    });
  });

  describe("Workflow: submitForApproval, approveQuote, denyQuote", () => {
    it("should throw AppError if customer is missing when submitting for approval", async () => {
      (mockQuoteRepo.findById as any).mockResolvedValue({
        status: "draft",
        customerId: undefined,
        rooms: [{ items: [{ id: "1" }] }],
        total: 500,
      });

      expect(quoteService.submitForApproval(companyId, quoteId)).rejects.toThrow(
        new AppError(400, "Customer must be selected before submitting for approval.", "VALIDATION_ERROR")
      );
    });

    it("should throw AppError if total is 0 or no rooms/items when submitting", async () => {
      (mockQuoteRepo.findById as any).mockResolvedValue({
        status: "draft",
        customerId: new ObjectId(),
        rooms: [],
        total: 0,
      });

      expect(quoteService.submitForApproval(companyId, quoteId)).rejects.toThrow(
        new AppError(400, "Quote must have at least one room with at least one product.", "VALIDATION_ERROR")
      );
    });

    it("should not submit while a measured product has no measurements", async () => {
      const item = { id: "i1", quantity: 1, totalPrice: 100 };
      const quote = (extra: object) => ({
        status: "draft",
        customerId: new ObjectId(),
        rooms: [{ id: "r1", items: [{ ...item, ...extra }] }],
        total: 100,
      });
      (mockQuoteRepo.findById as any).mockResolvedValue(quote({ unitHint: { unit: "m2" } }));
      expect(quoteService.submitForApproval(companyId, quoteId)).rejects.toMatchObject({ statusCode: 400, code: "MEASURE_MISSING" });

      (mockQuoteRepo.findById as any).mockResolvedValue(quote({ measure: { unit: "m2", width: 120, height: 240, count: 1 } }));
      (mockQuoteRepo.update as any).mockResolvedValue({ status: "sent_for_approval" });
      expect((await quoteService.submitForApproval(companyId, quoteId)).status).toBe("sent_for_approval");
    });

    it("should allow approving only quotes in 'sent_for_approval' status", async () => {
      (mockQuoteRepo.findById as any).mockResolvedValue({
        status: "draft", // not sent_for_approval
      });

      expect(quoteService.approveQuote(companyId, quoteId)).rejects.toThrow(
        new AppError(400, "Only quotes sent for approval can be approved.", "INVALID_STATUS")
      );

      (mockQuoteRepo.findById as any).mockResolvedValue({
        status: "sent_for_approval",
      });
      (mockQuoteRepo.update as any).mockResolvedValue({
        status: "approved",
      });

      const approved = await quoteService.approveQuote(companyId, quoteId);
      expect(approved.status).toBe("approved");
    });
  });

  describe("Quote Item Labels", () => {
    it("should manage labels (add, list, update, delete)", async () => {
      (mockLabelRepo.create as any).mockResolvedValue({ id: "label-1", name: "Tül" });
      (mockLabelRepo.findAll as any).mockResolvedValue([{ id: "label-1", name: "Tül" }]);
      (mockLabelRepo.update as any).mockResolvedValue({ id: "label-1", name: "Güneşlik" });
      (mockLabelRepo.delete as any).mockResolvedValue(undefined);

      const created = await quoteService.addQuoteItemLabel(companyId, "Fon");
      expect(created.name).toBe("Fon");

      const list = await quoteService.listQuoteItemLabels(companyId);
      expect(list.length).toBe(1);

      const updated = await quoteService.updateQuoteItemLabel(companyId, "label-1", "Güneşlik");
      expect(updated.name).toBe("Güneşlik");

      await expect(quoteService.deleteQuoteItemLabel(companyId, "label-1")).resolves.toBeUndefined();
    });
  });

  describe("Guards", () => {
    const draft = (overrides: object = {}) => ({
      _id: quoteId, creatorId: "user-1", status: "draft", currency: "TRY", conversions: { TRY: 1, USD: 40, EUR: 50 },
      rooms: [{ id: "r1", name: "Salon", items: [{ id: "i1", name: "Tül", quantity: 1, unitPrice: 100, originalCurrency: "TRY", convertedUnitPrice: 100, totalPrice: 100 }] }],
      total: 100, discountPercent: 0, ...overrides,
    });
    const reason = (promise: Promise<unknown>) => promise.then(() => "ok", (e) => e.code);
    const useQuote = (quote: any) => {
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation(async (_c: string, _i: string, u: any) => Object.assign(quote, u));
      return quote;
    };

    it("lets an employee reach only their own quotes, admins all", async () => {
      const id = new ObjectId().toHexString();
      useQuote(draft());
      expect(await reason(quoteService.ensureAccess(companyId, id, "user-2", "user"))).toBe("QUOTE_FORBIDDEN");
      expect(await reason(quoteService.ensureAccess(companyId, id, "user-1", "user"))).toBe("ok");
      expect(await reason(quoteService.ensureAccess(companyId, id, "user-2", "admin"))).toBe("ok");
    });

    it("rejects duplicate label names ignoring case, but lets a label keep its own", async () => {
      (mockLabelRepo.findAll as any).mockResolvedValue([{ id: "l1", name: "İnce Tül" }, { id: "l2", name: "Fon" }]);
      (mockLabelRepo.update as any).mockResolvedValue({ id: "l1", name: "ince tül" });
      expect(await reason(quoteService.addQuoteItemLabel(companyId, " ince tül "))).toBe("LABEL_EXISTS");
      expect(await reason(quoteService.updateQuoteItemLabel(companyId, "l2", "İNCE TÜL"))).toBe("LABEL_EXISTS");
      expect(await reason(quoteService.updateQuoteItemLabel(companyId, "l1", "ince tül"))).toBe("ok");
    });

    it("rejects row discounts above 100% or the unit price, and unknown items", async () => {
      useQuote(draft());
      const discount = (discountType: "percentage" | "amount", discountValue: number) =>
        reason(quoteService.updateItem(companyId, quoteId, "r1", "i1", { discountType, discountValue }));
      expect(await discount("percentage", 150)).toBe("INVALID_DISCOUNT");
      expect(await discount("amount", 101)).toBe("INVALID_DISCOUNT");
      expect(await discount("amount", 100)).toBe("ok");
      expect(await reason(quoteService.removeItem(companyId, quoteId, "r1", "nope"))).toBe("ITEM_NOT_FOUND");
    });

    it("rounds row totals to kuruş", async () => {
      const quote = useQuote(draft());
      await quoteService.updateItem(companyId, quoteId, "r1", "i1", { quantity: 2.625, customPrice: 227.285 });
      expect(quote.rooms[0].items[0].totalPrice).toBe(596.62);
    });

    it("keeps values when the quote currency changes", async () => {
      const quote = useQuote(draft({ discountFixedAmount: 20 }));
      await quoteService.updateQuoteCurrency(companyId, quoteId, "USD");
      expect(quote.conversions).toEqual({ TRY: 1 / 40, USD: 1, EUR: 50 / 40 });
      expect(quote).toMatchObject({ total: 2.5, discountFixedAmount: 0.5, totalWithVat: 2 });
    });
  });

  describe("Quote Item Description CRUD", () => {
    const baseQuoteWithItem = (desc?: string): Quote => ({
      _id: new ObjectId(),
      companyId,
      quoteNumber: "QT-2026-0001",
      creatorId: "user-1",
      currency: "TRY",
      conversions: { TRY: 1, USD: 1, EUR: 1 },
      status: "draft",
      total: 100,
      discountPercent: 0,
      totalAfterDiscount: 100,
      createdAt: Timestamp.now(),
      rooms: [
        {
          id: "room-1",
          name: "Salon",
          total: 100,
          items: [
            {
              id: "item-1",
              name: "Perde",
              publicName: "",
              description: desc,
              quantity: 1,
              unitPrice: 100,
              originalCurrency: "TRY",
              convertedUnitPrice: 100,
              discountAmount: 0,
              totalPrice: 100,
            },
          ],
        },
      ],
    });

    it("should update item description and return updated quote to client", async () => {
      const quote = baseQuoteWithItem();
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...quote, ...updates })
      );

      const result = await quoteService.updateItemDescription(
        companyId,
        quoteId,
        "room-1",
        "item-1",
        "Özel pile dikim yapılacak, ekstra kumaş eklendi."
      );

      expect(mockQuoteRepo.update).toHaveBeenCalled();
      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.description).toBe("Özel pile dikim yapılacak, ekstra kumaş eklendi.");
    });

    it("should get item description", async () => {
      const quote = baseQuoteWithItem("Mevcut açıklama metni");
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);

      const result = await quoteService.getItemDescription(companyId, quoteId, "room-1", "item-1");
      expect(result.description).toBe("Mevcut açıklama metni");
    });

    it("should delete item description", async () => {
      const quote = baseQuoteWithItem("Silinecek açıklama");
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...quote, ...updates })
      );

      const result = await quoteService.deleteItemDescription(companyId, quoteId, "room-1", "item-1");
      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.description).toBeUndefined();
    });

    it("should throw 404 if item not found when updating description", async () => {
      const quote = baseQuoteWithItem();
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);

      expect(
        quoteService.updateItemDescription(companyId, quoteId, "room-1", "non-existent-item", "Test")
      ).rejects.toThrow(new AppError(404, "Item not found", "ITEM_NOT_FOUND"));
    });
  });

  describe("Quote Item VAT / KDV CRUD & Calculations", () => {
    const baseQuoteForVat = (vatRate?: number): Quote => ({
      _id: new ObjectId(),
      companyId,
      quoteNumber: "QT-2026-0001",
      creatorId: "user-1",
      currency: "TRY",
      conversions: { TRY: 1, USD: 1, EUR: 1 },
      status: "draft",
      total: 1000,
      discountPercent: 0,
      totalAfterDiscount: 1000,
      createdAt: Timestamp.now(),
      rooms: [
        {
          id: "room-1",
          name: "Salon",
          total: 1000,
          items: [
            {
              id: "item-1",
              name: "Motorlu Rustik",
              publicName: "",
              quantity: 2,
              unitPrice: 500,
              originalCurrency: "TRY",
              convertedUnitPrice: 500,
              discountAmount: 0,
              totalPrice: 1000,
              vatRate,
            },
          ],
        },
      ],
    });

    it("should update item VAT (20%) and calculate vatAmount and totalPriceWithVat", async () => {
      const quote = baseQuoteForVat();
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...quote, ...updates })
      );

      const result = await quoteService.updateItemVat(companyId, quoteId, "room-1", "item-1", 20);

      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.vatRate).toBe(20);
      expect(updatedItem.vatAmount).toBe(200); // 1000 * 20% = 200
      expect(updatedItem.totalPriceWithVat).toBe(1200); // 1000 + 200 = 1200
      expect(result.totalVat).toBe(200);
      expect(result.totalWithVat).toBe(1200);
    });

    it("should allow vatRate = 0 (KDV 0 seçilebilir)", async () => {
      const quote = baseQuoteForVat(20);
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...quote, ...updates })
      );

      const result = await quoteService.updateItemVat(companyId, quoteId, "room-1", "item-1", 0);

      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.vatRate).toBe(0);
      expect(updatedItem.vatAmount).toBe(0);
      expect(updatedItem.totalPriceWithVat).toBe(1000);
      expect(result.totalVat).toBe(0);
      expect(result.totalWithVat).toBe(1000);
    });

    it("should delete item VAT and reset to undefined/0", async () => {
      const quote = baseQuoteForVat(20);
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...quote, ...updates })
      );

      const result = await quoteService.deleteItemVat(companyId, quoteId, "room-1", "item-1");

      const updatedItem = result.rooms[0]!.items[0]!;
      expect(updatedItem.vatRate).toBeUndefined();
      expect(updatedItem.vatAmount).toBe(0);
      expect(result.totalVat).toBe(0);
    });

    it("should get item VAT info", async () => {
      const quote = baseQuoteForVat(10);
      quote.rooms[0]!.items[0]!.vatAmount = 100;
      quote.rooms[0]!.items[0]!.totalPriceWithVat = 1100;
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);

      const result = await quoteService.getItemVat(companyId, quoteId, "room-1", "item-1");
      expect(result.vatRate).toBe(10);
      expect(result.vatAmount).toBe(100);
      expect(result.totalPriceWithVat).toBe(1100);
    });
  });

  describe("Measured items (m² / pleat)", () => {
    const setup = (item: Partial<Quote["rooms"][0]["items"][0]> = {}) => {
      const quote = {
        _id: new ObjectId(), companyId, quoteNumber: "QT-1", creatorId: "u", currency: "TRY",
        conversions: { TRY: 1, USD: 1, EUR: 1 }, status: "draft", total: 0, discountPercent: 0,
        totalAfterDiscount: 0, createdAt: Timestamp.now(),
        rooms: [{
          id: "room-1", name: "Salon", total: 0,
          items: [{
            id: "item-1", name: "Stor", publicName: "", quantity: 2, unitPrice: 400, originalCurrency: "TRY",
            convertedUnitPrice: 400, discountAmount: 0, totalPrice: 800, ...item,
          }],
        }],
      } as Quote;
      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_c: string, _i: string, u: any) => Promise.resolve({ ...quote, ...u }));
    };
    const m2 = { unit: "m2", width: 250, height: 260, count: 2 } as const;
    const update = async (updates: Parameters<QuoteService["updateItem"]>[4]) =>
      (await quoteService.updateItem(companyId, quoteId, "room-1", "item-1", updates)).rooms[0]!.items[0]!;

    it("prices the line by area", async () => {
      setup();
      const item = await update({ measure: m2 });
      expect(item.measure).toEqual(m2);
      expect(item.quantity).toBe(13);
      expect(item.totalPrice).toBe(5200);
    });

    it("prices the line by pleated metres", async () => {
      setup({ unitPrice: 300 });
      const item = await update({ measure: { unit: "pleat", width: 247.5, pleat: 2.5, count: 1 } });
      expect(item.quantity).toBe(6.1875);
      expect(item.totalPrice).toBe(1856.25);
    });

    it("returns to the piece count when the measure is cleared", async () => {
      setup({ quantity: 13, measure: m2 });
      const item = await update({ measure: null });
      expect(item.quantity).toBe(2);
      expect("measure" in item).toBe(false);
    });

    it("drops the measure when an older app only sends a quantity", async () => {
      setup({ quantity: 13, measure: m2 });
      const item = await update({ quantity: 5 });
      expect(item.quantity).toBe(5);
      expect("measure" in item).toBe(false);
    });

    it("keeps the measure when only the price changes", async () => {
      setup({ quantity: 13, measure: m2 });
      const item = await update({ customPrice: 100 });
      expect(item.measure).toEqual(m2);
      expect(item.totalPrice).toBe(1300);
    });

    it("adds a custom item with its measure and ignores the sent quantity", async () => {
      setup();
      const quote = await quoteService.addCustomItemToRoom(companyId, quoteId, "room-1", {
        name: "Tül", quantity: 99, unitPrice: 300, currency: "TRY",
        measure: { unit: "pleat", width: 247.5, pleat: 2.35, count: 2 },
      });
      const item = quote.rooms[0]!.items.at(-1)!;
      expect(item.measure).toEqual({ unit: "pleat", width: 247.5, pleat: 2.35, count: 2 });
      expect(item.quantity).toBe(11.6325);
      expect(item.totalPrice).toBeCloseTo(3489.75, 6);
    });

    it("adds a custom item without a measure by its quantity", async () => {
      setup();
      const quote = await quoteService.addCustomItemToRoom(companyId, quoteId, "room-1", {
        name: "Korniş", quantity: 3, unitPrice: 100, currency: "TRY",
      });
      const item = quote.rooms[0]!.items.at(-1)!;
      expect(item.quantity).toBe(3);
      expect("measure" in item).toBe(false);
    });

    it("gives a custom item its group's minimum, and its unit only when no measure is sent", async () => {
      setup();
      const add = async (input: Partial<Parameters<typeof quoteService.addCustomItemToRoom>[3]>) =>
        (await quoteService.addCustomItemToRoom(companyId, quoteId, "room-1", { name: "Stor", quantity: 1, unitPrice: 200, currency: "TRY", ...input }))
          .rooms[0]!.items.at(-1)!;

      const measured = await add({ categoryId: "stor", measure: { unit: "m2", width: 80, height: 260, count: 1 } });
      expect(measured).toMatchObject({ minSize: { width: 100, height: 200 }, quantity: 2.6, totalPrice: 520 });
      expect("unitHint" in measured).toBe(false);

      const unmeasured = await add({ categoryId: "stor" });
      expect(unmeasured).toMatchObject({ minSize: { width: 100, height: 200 }, unitHint: { unit: "m2" }, quantity: 1, totalPrice: 200 });

      const venetian = await add({ name: "Jaluzi", categoryId: "jaluzi", measure: { unit: "m2", width: 50, height: 300, count: 1 } });
      expect(venetian).toMatchObject({ minSize: { area: 1 }, quantity: 1.5 });

      const plain = await add({ measure: { unit: "m2", width: 80, height: 260, count: 1 } });
      expect(plain.quantity).toBe(2.08);
      expect("minSize" in plain).toBe(false);

      await expect(add({ categoryId: "yok" })).rejects.toThrow(AppError);
    });

    it("rejects a measure whose computed quantity is above the limit", async () => {
      setup();
      await expect(update({ measure: { unit: "m2", width: 10_000, height: 10_000, count: 11 } })).rejects.toThrow(AppError);
    });
  });

  describe("addCustomItemToRoom with the company's default VAT", () => {
    const quote = () => ({
      _id: quoteId, status: "draft", currency: "TRY", conversions: { TRY: 1, USD: 35, EUR: 38 }, rooms: [{ id: "room-1", name: "Salon", items: [] }], discountPercent: 0,
    });
    const add = async (vatRate?: number) => {
      (mockQuoteRepo.findById as any).mockResolvedValue(quote());
      (mockQuoteRepo.update as any).mockImplementation((_c: string, _i: string, u: any) => Promise.resolve({ ...quote(), ...u }));
      const result = await quoteService.addCustomItemToRoom(companyId, quoteId, "room-1", { name: "Kumaş", quantity: 1, unitPrice: 100, currency: "TRY", vatRate });
      return result.rooms[0]!.items[0]!;
    };

    it("uses the default when no VAT is chosen, and the chosen one (0% too) otherwise", async () => {
      findCompany.mockImplementation(async () => ({ _id: companyId, name: "Firma", defaultVatRate: 20 }));
      expect(await add()).toMatchObject({ vatRate: 20, vatAmount: 20 });
      expect(await add(0)).toMatchObject({ vatRate: 0, vatAmount: 0 });
      expect(await add(10)).toMatchObject({ vatRate: 10, vatAmount: 10 });
    });

    it("leaves the item without VAT when the company has no default", async () => {
      expect((await add()).vatRate).toBeUndefined();
    });
  });

  describe("addCustomItemToRoom with description & VAT", () => {
    it("should save description and vatRate when adding custom item", async () => {
      const quote: Quote = {
        _id: new ObjectId(),
        companyId,
        quoteNumber: "QT-2026-0001",
        creatorId: "user-1",
        currency: "TRY",
        conversions: { TRY: 1, USD: 1, EUR: 1 },
        status: "draft",
        total: 0,
        discountPercent: 0,
        totalAfterDiscount: 0,
        createdAt: Timestamp.now(),
        rooms: [
          {
            id: "room-1",
            name: "Yatak Odası",
            total: 0,
            items: [],
          },
        ],
      };

      (mockQuoteRepo.findById as any).mockResolvedValue(quote);
      (mockQuoteRepo.update as any).mockImplementation((_cid: string, _id: string, updates: any) =>
        Promise.resolve({ ...quote, ...updates })
      );

      const result = await quoteService.addCustomItemToRoom(companyId, quoteId, "room-1", {
        name: "Özel Kumaş",
        quantity: 3,
        unitPrice: 200,
        currency: "TRY",
        description: "İthal kadife kumaş",
        vatRate: 20,
      });

      const item = result.rooms[0]!.items[0]!;
      expect(item.description).toBe("İthal kadife kumaş");
      expect(item.vatRate).toBe(20);
      expect(item.vatAmount).toBe(120); // 600 * 20% = 120
      expect(item.totalPrice).toBe(600);
      expect(item.totalPriceWithVat).toBe(720);
      expect(result.totalVat).toBe(120);
      expect(result.totalWithVat).toBe(720);
    });
  });
});

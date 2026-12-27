import { QuoteRepository } from "@/repositories/quote.repository";
import { ProductRepository } from "@/repositories/product.repository";
import { VendorRepository } from "@/repositories/vendor.repository";
import { CompanyRepository } from "@/repositories/company.repository";
import { CustomerService } from "@/services/customer.service";
import {
  type Quote,
  type QuoteConversion,
  type QuoteItem,
  type QuoteRoom,
  quoteSchema,
  type AddItemsToRoomInput,
  type AddCustomItemInput,
  type UpdateQuoteItemInput,
  type QuoteItemMeasure,
  type QuoteItemMinSize,
  type QuoteItemUnitHint,
  MAX_ITEM_QUANTITY,
  type QuoteItemLabel,
  type UpdateDiscountInput
} from "@/types/quotes/quote";
import { AppError } from "@/middleware/error-handler";
import type { UserRole } from "@/types/user/fi_user";
import { ObjectId } from "mongodb";
import type { Currency } from "@/types/currency";
import { QuoteItemLabelRepository } from "@/repositories/quote-item-label.repository";
import { getClient } from "@/config/database";
import { computeQuoteSummary } from "@/services/quote-summary";
import { measureQuantity } from "@/services/quote-measure";
import { ProductCategoryService } from "@/services/product-category.service";
import type { ProductCategory } from "@/types/vendor/product/product_category";

export class QuoteService {
  private repository: QuoteRepository;
  private productRepository: ProductRepository;
  private customerService: CustomerService;
  private quoteItemLabelRepository: QuoteItemLabelRepository;
  private categoryService: Pick<ProductCategoryService, "list">;
  private vendorRepository: Pick<VendorRepository, "findById">;
  private companyRepository: Pick<CompanyRepository, "findById">;

  constructor(
    repository?: QuoteRepository,
    productRepository?: ProductRepository,
    customerService?: CustomerService,
    quoteItemLabelRepository?: QuoteItemLabelRepository,
    categoryService?: Pick<ProductCategoryService, "list">,
    vendorRepository?: Pick<VendorRepository, "findById">,
    companyRepository?: Pick<CompanyRepository, "findById">
  ) {
    this.repository = repository ?? new QuoteRepository();
    this.productRepository = productRepository ?? new ProductRepository();
    this.customerService = customerService ?? new CustomerService();
    this.quoteItemLabelRepository = quoteItemLabelRepository ?? new QuoteItemLabelRepository();
    this.categoryService = categoryService ?? new ProductCategoryService();
    this.vendorRepository = vendorRepository ?? new VendorRepository();
    this.companyRepository = companyRepository ?? new CompanyRepository();
  }

  /** Firmanın varsayılan KDV'si; ürün, tedarikçi ya da kullanıcı KDV vermediyse satıra o yazılır */
  private async companyDefaultVat(companyId: string): Promise<number | undefined> {
    return (await this.companyRepository.findById(companyId))?.defaultVatRate;
  }

  async createQuote(companyId: string, creatorId: string, creatorName: string, currency: Currency, conversions: QuoteConversion): Promise<Quote> {
    const quoteNumber = await this.repository.getNextQuoteNumber(companyId);

    const quote: Quote = quoteSchema.parse({
      companyId,
      quoteNumber,
      creatorId,
      creatorName,
      currency,
      conversions,
      rooms: [],
      status: "draft",
    });

    return await this.repository.create(companyId, quote);
  }

  async getQuote(companyId: string, id: string): Promise<Quote> {
    const quote = await this.repository.findById(companyId, id);
    if (!quote) {
      throw new AppError(404, "Quote not found", "QUOTE_NOT_FOUND");
    }
    return this.withSummary(quote);
  }

  /** listQuotes ile aynı görünürlük kuralı: çalışan yalnızca kendi teklifini açar, düzenler ve sonuçlandırır */
  async ensureAccess(companyId: string, id: string, userId: string, role: string): Promise<void> {
    if (role === "admin" || role === "sudo" || !ObjectId.isValid(id)) return;
    const quote = await this.repository.findById(companyId, id);
    if (quote && String(quote.creatorId) !== String(userId)) {
      throw new AppError(403, "You can only access your own quotes", "QUOTE_FORBIDDEN");
    }
  }

  /**
   * Okunan teklifin toplamlarını her zaman güncel kuralla döndürür; eski kayıtlarda
   * (KDV'nin indirimden önce hesaplandığı ya da discountAmount'un olmadığı) da
   * istemci tutarlı sayılar görür.
   */
  private withSummary(quote: Quote): Quote {
    return { ...quote, ...computeQuoteSummary(quote.rooms, quote.discountPercent, quote.discountFixedAmount) };
  }

  async updateQuoteCustomer(
    companyId: string,
    id: string,
    input: { customerId?: string; newCustomer?: { name: string; surname: string; phoneNumber?: string } }
  ): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    let customerId: string | undefined = input.customerId;
    let customerName: string | undefined;

    if (input.newCustomer) {
      const created = await this.customerService.createCustomer(companyId, {
        name: input.newCustomer.name,
        surname: input.newCustomer.surname,
        phoneNumber: input.newCustomer.phoneNumber,
        status: "active"
      } as any);
      customerId = created._id?.toString();
      customerName = `${created.name} ${created.surname}`;
    } else if (customerId) {
      const customer = await this.customerService.getCustomer(companyId, customerId);
      if (!customer) {
        throw new AppError(400, "Customer not found", "CUSTOMER_NOT_FOUND");
      }
      customerName = `${customer.name} ${customer.surname}`;
    }

    const updated = await this.repository.update(companyId, id, {
      customerId: customerId ? new ObjectId(customerId) : undefined,
      customerName,
    });

    return updated!;
  }

  async updateQuoteCurrency(companyId: string, id: string, currency: Currency): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    // Kurlar yeni para birimine çevrilir (1 USD = 42 ₺ → 1 ₺ = 1/42 USD): ürünlerin değeri değişmez
    const base = quote.conversions[currency];
    if (!base || base <= 0) {
      throw new AppError(400, `Conversion rate for ${currency} is not defined in this quote.`, "CONVERSION_MISSING");
    }
    const conversions = Object.fromEntries(
      Object.entries(quote.conversions).map(([code, rate]) => [code, code === currency ? 1 : rate / base])
    );

    await this.repository.update(companyId, id, {
      currency,
      conversions: conversions as any,
      ...(quote.discountFixedAmount && { discountFixedAmount: Math.round((quote.discountFixedAmount / base) * 100) / 100 }),
    });

    return await this.recalculateQuoteTotal(companyId, id);
  }

  async updateQuoteConversions(companyId: string, id: string, conversions: Record<string, number>): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    // Ensure base currency rate is 1
    conversions[quote.currency] = 1;

    await this.repository.update(companyId, id, { conversions: conversions as any });

    return await this.recalculateQuoteTotal(companyId, id);
  }

  async addRoom(companyId: string, id: string, name: string): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room: QuoteRoom = {
      id: new ObjectId().toHexString(),
      name,
      items: [],
      total: 0,
      totalVat: 0,
      totalWithVat: 0,
    };

    const updated = await this.repository.update(companyId, id, {
      rooms: [...quote.rooms, room],
    });

    return updated!;
  }

  async deleteRoom(companyId: string, id: string, roomId: string): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const roomExists = quote.rooms.some(r => r.id === roomId);
    if (!roomExists) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    const updatedRooms = quote.rooms.filter(r => r.id !== roomId);

    await this.repository.update(companyId, id, { rooms: updatedRooms });
    return await this.recalculateQuoteTotal(companyId, id);
  }

  async updateRoomName(companyId: string, id: string, roomId: string, name: string): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    room.name = name;

    const updated = await this.repository.update(companyId, id, { rooms: quote.rooms });
    return updated!;
  }

  async addItemsToRoom(
    companyId: string,
    id: string,
    roomId: string,
    itemsInput: AddItemsToRoomInput["items"]
  ): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    const newItems: QuoteItem[] = [];
    let categories: ProductCategory[] | undefined;
    // Aynı tedarikçinin ürünleri için tek sorgu
    const vendorVat = new Map<string, Promise<number | undefined>>();
    const vendorVatOf = (vendorId: string) => {
      let vat = vendorVat.get(vendorId);
      if (!vat) {
        vat = this.vendorRepository.findById(vendorId, companyId).then((v) => v?.vatRate);
        vendorVat.set(vendorId, vat);
      }
      return vat;
    };
    let companyVat: Promise<number | undefined> | undefined;

    for (const input of itemsInput) {
      let product = await this.productRepository.findById(input.productId, companyId);
      if (!product) {
        product = await this.productRepository.findById(input.productId);
      }
      if (!product) {
        throw new AppError(400, `Product not found: ${input.productId}`, "PRODUCT_NOT_FOUND");
      }

      if (product.categoryId) categories ??= await this.categoryService.list(companyId);
      const category = categories?.find((c) => c.id === product.categoryId);
      const unitHint = this.unitHintOf(category);
      const minSize = this.minSizeOf(category);

      const conversionRate = quote.conversions[product.currency];
      if (!conversionRate) {
        throw new AppError(400, `Conversion rate for ${product.currency} is not defined in this quote.`, "CONVERSION_MISSING");
      }

      const unitPrice = input.customPrice ?? product.salePrice ?? product.price;
      this.ensureValidDiscount(input.discountType, input.discountValue, unitPrice);
      const convertedUnitPrice = unitPrice * conversionRate;
      // Toplu girilen KDV > ürünün KDV'si > tedarikçinin KDV'si > firmanın varsayılan KDV'si
      const vatRate =
        input.vatRate ??
        product.vatRate ??
        (product.vendorId ? await vendorVatOf(String(product.vendorId)) : undefined) ??
        (await (companyVat ??= this.companyDefaultVat(companyId)));
      const { discountAmount, totalPrice, vatAmount, totalPriceWithVat } = this.calculateItemTotals(
        input.quantity,
        convertedUnitPrice,
        input.discountType,
        input.discountValue,
        conversionRate,
        vatRate
      );

      newItems.push({
        id: new ObjectId().toHexString(),
        productId: product._id!,
        name: product.name,
        publicName: "",
        description: input.description,
        quantity: input.quantity,
        ...(unitHint && { unitHint }),
        ...(minSize && { minSize }),
        unitPrice,
        originalCurrency: product.currency,
        convertedUnitPrice,
        discountType: input.discountType,
        discountValue: input.discountValue,
        discountAmount,
        vatRate,
        vatAmount,
        totalPriceWithVat,
        totalPrice,
      });
    }

    room.items.push(...newItems);

    await this.repository.update(companyId, id, { rooms: quote.rooms });
    return await this.recalculateQuoteTotal(companyId, id);
  }

  /** Grubun birimi teklif satırının başlangıç birimidir; adetli grupta ipucu gerekmez */
  private unitHintOf(category: ProductCategory | undefined): QuoteItemUnitHint | undefined {
    if (!category || category.unit === "piece") return undefined;
    return { unit: category.unit, ...(category.pleat && { pleat: category.pleat }) };
  }

  /** m²'li grubun en az faturalanan ölçüsü; satıra kopyalanır */
  private minSizeOf(category: ProductCategory | undefined): QuoteItemMinSize | undefined {
    if (category?.unit !== "m2" || (!category.minWidth && !category.minHeight && !category.minArea)) return undefined;
    return {
      ...(category.minWidth && { width: category.minWidth }),
      ...(category.minHeight && { height: category.minHeight }),
      ...(category.minArea && { area: category.minArea }),
    };
  }

  /** Firmanın grubu (gizli olsa da); yoksa 400 */
  private async categoryOf(companyId: string, categoryId: string): Promise<ProductCategory> {
    const category = (await this.categoryService.list(companyId)).find((c) => c.id === categoryId);
    if (!category) throw new AppError(400, "Ürün grubu bulunamadı", "CATEGORY_NOT_FOUND");
    return category;
  }

  /** Ölçüden m² / metre; sınır dışıysa 400 */
  private quantityOf(measure: QuoteItemMeasure, minSize?: QuoteItemMinSize): number {
    const quantity = measureQuantity(measure, minSize);
    if (quantity <= 0 || quantity > MAX_ITEM_QUANTITY) {
      throw new AppError(400, "Ölçüden hesaplanan miktar geçersiz", "INVALID_MEASURE");
    }
    return quantity;
  }

  async addCustomItemToRoom(
    companyId: string,
    id: string,
    roomId: string,
    input: AddCustomItemInput
  ): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    const conversionRate = quote.conversions[input.currency];
    if (!conversionRate) {
      throw new AppError(400, `Conversion rate for ${input.currency} is not defined in this quote.`, "CONVERSION_MISSING");
    }

    const category = input.categoryId ? await this.categoryOf(companyId, input.categoryId) : undefined;
    // Ölçüsü verilen satır zaten o birimle açılır; ipucu yalnızca ölçüsüz satıra
    const unitHint = input.measure ? undefined : this.unitHintOf(category);
    const minSize = this.minSizeOf(category);
    const quantity = input.measure ? this.quantityOf(input.measure, minSize) : input.quantity;
    this.ensureValidDiscount(input.discountType, input.discountValue, input.unitPrice);
    const convertedUnitPrice = input.unitPrice * conversionRate;
    // KDV seçilmediyse (hızlı teklif, ilk teklif, boş bırakılan alan) firmanın varsayılan KDV'si
    const vatRate = input.vatRate ?? (await this.companyDefaultVat(companyId));
    const { discountAmount, totalPrice, vatAmount, totalPriceWithVat } = this.calculateItemTotals(
      quantity,
      convertedUnitPrice,
      input.discountType,
      input.discountValue,
      conversionRate,
      vatRate
    );

    const newItem: QuoteItem = {
      id: new ObjectId().toHexString(),
      name: input.name,
      publicName: "",
      description: input.description,
      quantity,
      ...(input.measure && { measure: input.measure }),
      ...(unitHint && { unitHint }),
      ...(minSize && { minSize }),
      unitPrice: input.unitPrice,
      originalCurrency: input.currency,
      convertedUnitPrice,
      discountType: input.discountType,
      discountValue: input.discountValue,
      discountAmount,
      vatRate,
      vatAmount,
      totalPriceWithVat,
      totalPrice,
    };

    room.items.push(newItem);

    await this.repository.update(companyId, id, { rooms: quote.rooms });
    return await this.recalculateQuoteTotal(companyId, id);
  }

  async updateItemPublicName(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string,
    publicName: string
  ): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    const item = room.items.find(i => i.id === itemId);
    if (!item) {
      throw new AppError(404, "Item not found", "ITEM_NOT_FOUND");
    }

    item.publicName = publicName;

    const updated = await this.repository.update(companyId, id, { rooms: quote.rooms });
    return updated!;
  }

  /** Satır indirimi %100'ü ya da birim fiyatı aşamaz */
  private ensureValidDiscount(type: "percentage" | "amount" | null | undefined, value: number | null | undefined, unitPrice: number) {
    if (!type || !value) return;
    if (value > (type === "percentage" ? 100 : unitPrice)) {
      throw new AppError(400, "Discount cannot exceed the price", "INVALID_DISCOUNT");
    }
  }

  private calculateItemTotals(
    quantity: number,
    convertedUnitPrice: number,
    discountType?: "percentage" | "amount" | null,
    discountValue?: number | null,
    conversionRate: number = 1,
    vatRate?: number | null
  ): { discountAmount: number; totalPrice: number; vatAmount: number; totalPriceWithVat: number } {
    const rawTotal = quantity * convertedUnitPrice;
    let discountAmount = 0;

    if (discountType && discountValue !== undefined && discountValue !== null && discountValue > 0) {
      if (discountType === "percentage") {
        // discountValue is percentage (e.g. 15 for 15%)
        discountAmount = (rawTotal * Math.min(discountValue, 100)) / 100;
      } else if (discountType === "amount") {
        // discountValue is per-unit discount in originalCurrency, or total discount?
        // Let's standardise: discountValue in originalCurrency per unit
        // convertedDiscountPerUnit = discountValue * conversionRate
        const convertedDiscountPerUnit = discountValue * conversionRate;
        discountAmount = Math.min(rawTotal, quantity * convertedDiscountPerUnit);
      }
    }

    // Kuruşa yuvarlanır: ekranda görünen satırlar elle toplanınca ara toplam çıksın
    const totalPrice = Math.round(Math.max(0, rawTotal - discountAmount) * 100) / 100;
    const effectiveVatRate = vatRate !== undefined && vatRate !== null && vatRate >= 0 ? vatRate : undefined;
    const vatAmount = effectiveVatRate !== undefined
      ? Math.round((totalPrice * (effectiveVatRate / 100)) * 100) / 100
      : 0;
    const totalPriceWithVat = Math.round((totalPrice + vatAmount) * 100) / 100;

    return {
      discountAmount,
      totalPrice,
      vatAmount,
      totalPriceWithVat,
    };
  }

  async updateItem(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string,
    updates: {
      quantity?: number;
      measure?: QuoteItemMeasure | null;
      customPrice?: number;
      discountType?: "percentage" | "amount" | null;
      discountValue?: number | null;
      description?: string | null;
      vatRate?: number | null;
    }
  ): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    const item = room.items.find(i => i.id === itemId);
    if (!item) {
      throw new AppError(404, "Item not found", "ITEM_NOT_FOUND");
    }

    if (updates.measure) {
      item.quantity = this.quantityOf(updates.measure, item.minSize);
      item.measure = updates.measure;
      delete item.unitHint;
    } else if (updates.measure === null || updates.quantity !== undefined) {
      // Adede dönüş. Ölçüyü bilmeyen eski uygulama yalnızca miktar gönderir: ölçü de geçersiz kalır
      item.quantity = updates.quantity ?? item.measure?.count ?? item.quantity;
      delete item.measure;
      // Kullanıcı adedi seçti: grubun birimi bir daha önerilmez
      if (updates.measure === null) delete item.unitHint;
    }
    if (updates.customPrice !== undefined) {
      item.unitPrice = updates.customPrice;
    }
    if (updates.discountType !== undefined) {
      item.discountType = updates.discountType ?? undefined;
    }
    if (updates.discountValue !== undefined) {
      item.discountValue = updates.discountValue ?? undefined;
    }
    if (updates.description !== undefined) {
      item.description = updates.description && updates.description.trim() !== "" ? updates.description.trim() : undefined;
    }
    if (updates.vatRate !== undefined) {
      item.vatRate = updates.vatRate === null ? undefined : updates.vatRate;
    }

    // Yalnızca indirim değiştirilirken: fiyatı düşürülen eski satır hata vermesin (hesapta zaten sınırlanır)
    if (updates.discountType !== undefined || updates.discountValue !== undefined) {
      this.ensureValidDiscount(item.discountType, item.discountValue, item.unitPrice);
    }

    // If discountType is cleared or discountValue is cleared/0, reset them
    if (!item.discountType || !item.discountValue || item.discountValue <= 0) {
      item.discountType = undefined;
      item.discountValue = undefined;
      item.discountAmount = 0;
    }

    // Recalculate item prices
    const conversionRate = quote.conversions[item.originalCurrency] || 1;
    item.convertedUnitPrice = item.unitPrice * conversionRate;
    const { discountAmount, totalPrice, vatAmount, totalPriceWithVat } = this.calculateItemTotals(
      item.quantity,
      item.convertedUnitPrice,
      item.discountType,
      item.discountValue,
      conversionRate,
      item.vatRate
    );
    item.discountAmount = discountAmount;
    item.totalPrice = totalPrice;
    item.vatAmount = vatAmount;
    item.totalPriceWithVat = totalPriceWithVat;

    await this.repository.update(companyId, id, { rooms: quote.rooms });
    return await this.recalculateQuoteTotal(companyId, id);
  }

  async getItemDescription(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string
  ): Promise<{ description?: string }> {
    const quote = await this.getQuote(companyId, id);
    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }
    const item = room.items.find(i => i.id === itemId);
    if (!item) {
      throw new AppError(404, "Item not found", "ITEM_NOT_FOUND");
    }
    return { description: item.description };
  }

  async updateItemDescription(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string,
    description?: string | null
  ): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    const item = room.items.find(i => i.id === itemId);
    if (!item) {
      throw new AppError(404, "Item not found", "ITEM_NOT_FOUND");
    }

    item.description = description && description.trim() !== "" ? description.trim() : undefined;

    const updated = await this.repository.update(companyId, id, { rooms: quote.rooms });
    return updated!;
  }

  async deleteItemDescription(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string
  ): Promise<Quote> {
    return await this.updateItemDescription(companyId, id, roomId, itemId, undefined);
  }

  async getItemVat(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string
  ): Promise<{ vatRate?: number; vatAmount: number; totalPriceWithVat?: number }> {
    const quote = await this.getQuote(companyId, id);
    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }
    const item = room.items.find(i => i.id === itemId);
    if (!item) {
      throw new AppError(404, "Item not found", "ITEM_NOT_FOUND");
    }
    return {
      vatRate: item.vatRate,
      vatAmount: item.vatAmount || 0,
      totalPriceWithVat: item.totalPriceWithVat,
    };
  }

  async updateItemVat(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string,
    vatRate?: number | null
  ): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    const item = room.items.find(i => i.id === itemId);
    if (!item) {
      throw new AppError(404, "Item not found", "ITEM_NOT_FOUND");
    }

    if (vatRate === null || vatRate === undefined) {
      item.vatRate = undefined;
    } else {
      item.vatRate = vatRate;
    }

    const conversionRate = quote.conversions[item.originalCurrency] || 1;
    const { discountAmount, totalPrice, vatAmount, totalPriceWithVat } = this.calculateItemTotals(
      item.quantity,
      item.convertedUnitPrice,
      item.discountType,
      item.discountValue,
      conversionRate,
      item.vatRate
    );
    item.discountAmount = discountAmount;
    item.totalPrice = totalPrice;
    item.vatAmount = vatAmount;
    item.totalPriceWithVat = totalPriceWithVat;

    await this.repository.update(companyId, id, { rooms: quote.rooms });
    return await this.recalculateQuoteTotal(companyId, id);
  }

  async deleteItemVat(
    companyId: string,
    id: string,
    roomId: string,
    itemId: string
  ): Promise<Quote> {
    return await this.updateItemVat(companyId, id, roomId, itemId, null);
  }

  async removeItem(companyId: string, id: string, roomId: string, itemId: string): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    const room = quote.rooms.find(r => r.id === roomId);
    if (!room) {
      throw new AppError(404, "Room not found", "ROOM_NOT_FOUND");
    }

    if (!room.items.some(i => i.id === itemId)) {
      throw new AppError(404, "Item not found", "ITEM_NOT_FOUND");
    }

    room.items = room.items.filter(i => i.id !== itemId);

    await this.repository.update(companyId, id, { rooms: quote.rooms });
    return await this.recalculateQuoteTotal(companyId, id);
  }

  async submitForApproval(companyId: string, id: string): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    this.ensureEditable(quote);

    // Validation
    if (!quote.customerId) {
      throw new AppError(400, "Customer must be selected before submitting for approval.", "VALIDATION_ERROR");
    }

    if (quote.rooms.length === 0 || !quote.rooms.some(r => r.items.length > 0)) {
      throw new AppError(400, "Quote must have at least one room with at least one product.", "VALIDATION_ERROR");
    }

    // Birimi m² / metre olup ölçüsü girilmemiş satırın fiyatı 1 birimdir; gerçek tutar değildir
    if (quote.rooms.some((r) => r.items.some((i) => i.unitHint && !i.measure))) {
      throw new AppError(400, "Every measured product needs its measurements.", "MEASURE_MISSING");
    }

    if (quote.total <= 0) {
      throw new AppError(400, "Quote total must be greater than 0.", "VALIDATION_ERROR");
    }

    const updated = await this.repository.update(companyId, id, { status: "sent_for_approval" });
    return updated!;
  }

  async approveQuote(companyId: string, id: string): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    if (quote.status !== "sent_for_approval") {
      throw new AppError(400, "Only quotes sent for approval can be approved.", "INVALID_STATUS");
    }

    const updated = await this.repository.update(companyId, id, { status: "approved" });
    return updated!;
  }

  /** Teklifi kalıcı siler; yalnızca firma yöneticisi (admin/sudo). Satışlar teklife bağlı değildir. */
  async deleteQuote(companyId: string, id: string, userRole: UserRole): Promise<void> {
    if (userRole === "user") {
      throw new AppError(403, "Only company admins can delete quotes", "QUOTE_DELETE_FORBIDDEN");
    }
    if (!ObjectId.isValid(id)) {
      throw new AppError(404, "Quote not found", "QUOTE_NOT_FOUND");
    }
    const deleted = await this.repository.delete(companyId, id);
    if (!deleted) {
      throw new AppError(404, "Quote not found", "QUOTE_NOT_FOUND");
    }
  }

  async denyQuote(companyId: string, id: string): Promise<Quote> {
    const quote = await this.getQuote(companyId, id);
    if (quote.status !== "sent_for_approval") {
      throw new AppError(400, "Only quotes sent for approval can be denied.", "INVALID_STATUS");
    }

    const updated = await this.repository.update(companyId, id, { status: "denied" });
    return updated!;
  }

  async listQuotes(companyId: string, userId: string, role: string): Promise<Quote[]> {
    const isAdmin = role === "admin" || role === "sudo";
    const quotes = await this.repository.findAll(companyId, isAdmin ? {} : { creatorId: userId });
    return quotes.map((q) => this.withSummary(q));
  }

  /** listQuotes ile aynı görünürlük kuralı: admin/sudo tümünü, kullanıcı yalnızca kendi tekliflerini sayar */
  async quoteStatsByCustomer(companyId: string, userId: string, role: string) {
    const isAdmin = role === "admin" || role === "sudo";
    return this.repository.countByCustomerAndStatus(companyId, isAdmin ? {} : { creatorId: userId });
  }

  private async recalculateQuoteTotal(companyId: string, id: string): Promise<Quote> {
    const quote = await this.repository.findById(companyId, id);
    if (!quote) {
      return null as any;
    }

    for (const room of quote.rooms) {
      let roomTotal = 0;
      let roomVat = 0;
      for (const item of room.items) {
        // Re-apply conversion in case rates changed
        const rate = quote.conversions[item.originalCurrency] || 1;
        item.convertedUnitPrice = item.unitPrice * rate;
        const { discountAmount, totalPrice, vatAmount, totalPriceWithVat } = this.calculateItemTotals(
          item.quantity,
          item.convertedUnitPrice,
          item.discountType,
          item.discountValue,
          rate,
          item.vatRate
        );
        item.discountAmount = discountAmount;
        item.totalPrice = totalPrice;
        item.vatAmount = vatAmount;
        item.totalPriceWithVat = totalPriceWithVat;
        roomTotal += item.totalPrice;
        roomVat += item.vatAmount;
      }
      room.total = Math.round(roomTotal * 100) / 100;
      room.totalVat = Math.round(roomVat * 100) / 100;
      room.totalWithVat = Math.round((roomTotal + roomVat) * 100) / 100;
    }

    const updated = await this.repository.update(companyId, id, {
      rooms: quote.rooms,
      ...computeQuoteSummary(quote.rooms, quote.discountPercent, quote.discountFixedAmount),
    });

    return updated!;
  }

  /**
   * Yalnızca taslak düzenlenebilir. Onaya gönderilen teklif kilitlidir (arayüz de böyle gösterir):
   * aksi halde onaylayan kişi, gönderilenden farklı içerikte bir teklifi onaylamış olur.
   */
  private ensureEditable(quote: Quote) {
    if (quote.status === "sent_for_approval") {
      throw new AppError(400, "Quotes sent for approval are locked and cannot be edited.", "READ_ONLY_ERROR");
    }
    if (quote.status === "approved" || quote.status === "denied") {
      throw new AppError(400, "Approved or Denied quotes cannot be edited.", "READ_ONLY_ERROR");
    }
  }

  async updateDiscount(companyId: string, id: string, input: UpdateDiscountInput): Promise<Quote> {
    const mongoClient = getClient();
    const session = mongoClient.startSession();

    try {
      let result: Quote | null = null;

      await session.withTransaction(async () => {
        const quote = await this.repository.findById(companyId, id);
        if (!quote) {
          throw new AppError(404, "Quote not found", "QUOTE_NOT_FOUND");
        }

        this.ensureEditable(quote);

        const fixedAmount = "discountFixedAmount" in input ? input.discountFixedAmount : null;
        const percent = "discountPercent" in input ? input.discountPercent : 0;

        // Ürünsüz teklife indirim eklenemez ama var olan her zaman kaldırılabilir
        if (quote.total === 0 && (fixedAmount || percent)) {
          throw new AppError(400, "Cannot apply discount to a quote with zero total.", "ZERO_TOTAL");
        }

        result = await this.repository.update(
          companyId,
          id,
          { discountFixedAmount: fixedAmount || null, ...computeQuoteSummary(quote.rooms, percent, fixedAmount) },
          session
        );
      });

      return result!;
    } finally {
      await session.endSession();
    }
  }

  // Quote Item Label Methods
  /** Aynı ad (büyük/küçük harf farkı dahil) ikinci kez eklenemez */
  private async ensureLabelNameFree(companyId: string, name: string, exceptId?: string): Promise<void> {
    const key = (value: string) => value.trim().toLocaleLowerCase("tr-TR");
    const labels = (await this.quoteItemLabelRepository.findAll(companyId)) ?? [];
    if (labels.some((label) => label.id !== exceptId && key(label.name) === key(name))) {
      throw new AppError(409, "Label already exists", "LABEL_EXISTS");
    }
  }

  async addQuoteItemLabel(companyId: string, name: string): Promise<QuoteItemLabel> {
    await this.ensureLabelNameFree(companyId, name);
    const quoteItemLabel = {
      id: new ObjectId().toHexString(),
      name,
    };

    await this.quoteItemLabelRepository.create(companyId, quoteItemLabel);
    return quoteItemLabel;
  }

  async listQuoteItemLabels(companyId: string): Promise<QuoteItemLabel[]> {
    return await this.quoteItemLabelRepository.findAll(companyId);
  }

  async updateQuoteItemLabel(companyId: string, id: string, name: string): Promise<QuoteItemLabel> {
    await this.ensureLabelNameFree(companyId, name, id);
    const quoteItemLabel = await this.quoteItemLabelRepository.update(companyId, { id, name });
    return quoteItemLabel!;
  }

  async deleteQuoteItemLabel(companyId: string, id: string): Promise<void> {
    await this.quoteItemLabelRepository.delete(companyId, id);
  }
}

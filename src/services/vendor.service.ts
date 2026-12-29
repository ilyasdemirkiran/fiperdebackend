import { VendorRepository } from "@/repositories/vendor.repository";
import { ProductRepository } from "@/repositories/product.repository";
import { VendorDocumentRepository } from "@/repositories/vendor-document.repository";
import { VendorPriceRateRepository } from "@/repositories/vendor-price-rate.repository";
import { ProductCategoryService } from "@/services/product-category.service";
import { isLinkedSupplier, isSupplierManaged, type Vendor } from "@/types/vendor/vendor";
import type { Product } from "@/types/vendor/product/product";
import type { VendorDocument, VendorDocumentMetadata } from "@/types/vendor/vendor_document";
import { ALLOWED_DOCUMENT_MIME_TYPES } from "@/types/vendor/vendor_document";
import type { VendorPriceRate } from "@/types/vendor/vendor_price_rate";
import { AppError } from "@/middleware/error-handler";
import { logger } from "@/utils/logger";
import type { UserRole } from "@/types/user/fi_user";
import { isAdmin } from "@/types/user/fi_user";
import { Timestamp } from "firebase-admin/firestore";
import { Binary, ObjectId } from "mongodb";
import { assertAcceptsProducts } from "@/services/supplier-managed";
import { hasChanges } from "@/services/vendor-sync";

export type BulkProductInput = Pick<Product, "name" | "price" | "currency" | "description"> & {
  /** Boş / null: kodsuz ürün */
  code?: string | null;
  /** Ürün grubu (hazır ya da firmanın); boş / null: grupsuz */
  categoryId?: string | null;
};

export class VendorService {
  private repository: VendorRepository;
  private productRepository: ProductRepository;
  private documentRepository: VendorDocumentRepository;
  private priceRateRepository: VendorPriceRateRepository;
  private categoryService: Pick<ProductCategoryService, "assertExists">;

  constructor(
    repository?: VendorRepository,
    productRepository?: ProductRepository,
    documentRepository?: VendorDocumentRepository,
    priceRateRepository?: VendorPriceRateRepository,
    categoryService?: Pick<ProductCategoryService, "assertExists">
  ) {
    this.repository = repository ?? new VendorRepository();
    this.productRepository = productRepository ?? new ProductRepository();
    this.documentRepository = documentRepository ?? new VendorDocumentRepository();
    this.priceRateRepository = priceRateRepository ?? new VendorPriceRateRepository();
    this.categoryService = categoryService ?? new ProductCategoryService();
  }

  private assertSudo(role: UserRole): void {
    if (role !== "sudo") {
      throw new AppError(403, "Only sudo users can perform this operation", "FORBIDDEN");
    }
  }

  // ========== COMPANY VENDOR MANAGEMENT ==========

  /**
   * Create vendor in company's database
   */
  async createVendor(
    companyId: string,
    data: Pick<Vendor, "name" | "phone" | "city" | "district" | "address" | "description"> & { vatRate?: number | null }
  ): Promise<Vendor> {
    const vendor: Omit<Vendor, "_id"> = {
      name: data.name,
      phone: data.phone,
      city: data.city,
      district: data.district,
      address: data.address,
      description: data.description,
      ...(data.vatRate != null && { vatRate: data.vatRate }),
      createdAt: Timestamp.now(),
    };

    return await this.repository.create(vendor, companyId);
  }

  /**
   * Tedarikçiyi ürünleriyle birlikte oluşturur. Ürünler yazılamazsa tedarikçi de geri alınır:
   * kullanıcı aynı tabloyu yeniden kaydedince ikinci bir tedarikçi oluşmaz.
   */
  async createVendorWithProducts(
    companyId: string,
    data: Parameters<VendorService["createVendor"]>[1],
    products: BulkProductInput[]
  ): Promise<{ vendor: Vendor; productCount: number }> {
    // Bilinmeyen grup tedarikçi açılmadan reddedilir
    await this.assertCategories(companyId, products);
    const vendor = await this.createVendor(companyId, data);
    const vendorId = String(vendor._id);
    try {
      const productCount = await this.insertProducts(companyId, vendorId, vendor.name, products);
      return { vendor, productCount };
    } catch (error) {
      try {
        await this.productRepository.deleteByVendorId(vendorId, companyId);
        await this.repository.delete(vendorId, companyId);
      } catch (rollbackError) {
        logger.error("Failed to roll back vendor after bulk product error", rollbackError);
      }
      throw error;
    }
  }

  /** Kayıtlı tedarikçiye toplu ürün ekler; eklenen ürün sayısını döner */
  async addProducts(companyId: string, vendorId: string, products: BulkProductInput[]): Promise<number> {
    const vendor = await this.getVendor(companyId, vendorId);
    assertAcceptsProducts(vendor);
    await this.assertCategories(companyId, products);
    return await this.insertProducts(companyId, vendorId, vendor.name, products);
  }

  /** Satırlardaki her farklı grubu bir kez doğrular */
  private async assertCategories(companyId: string, products: BulkProductInput[]): Promise<void> {
    const ids = new Set(products.map((p) => p.categoryId).filter((id): id is string => !!id));
    for (const id of ids) await this.categoryService.assertExists(companyId, id);
  }

  private async insertProducts(
    companyId: string,
    vendorId: string,
    vendorName: string,
    products: BulkProductInput[]
  ): Promise<number> {
    const now = Timestamp.now();
    const created = await this.productRepository.bulkCreate(
      products.map(
        ({ code, categoryId, ...p }) =>
          ({ ...p, ...(code && { code }), ...(categoryId && { categoryId }), vendorName, createdAt: now }) as Omit<Product, "_id">
      ),
      vendorId,
      companyId
    );
    return created.length;
  }

  /**
   * Get vendor from company's database
   */
  async getVendor(companyId: string, id: string): Promise<Vendor> {
    const vendor = await this.repository.findById(id, companyId);

    if (!vendor) {
      throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    }

    return vendor;
  }

  /**
   * List all vendors in company's database
   */
  async listVendorsForCompany(companyId: string): Promise<Vendor[]> {
    return await this.repository.findAll(companyId);
  }

  /**
   * Update vendor in company's database
   */
  async updateVendor(
    companyId: string,
    id: string,
    { vatRate, ...updates }: Partial<Pick<Vendor, "name" | "phone" | "city" | "district" | "address" | "description">> & {
      /** null: kaldır; alan yoksa değişmez (KDV'yi bilmeyen eski uygulama silmesin) */
      vatRate?: number | null;
    }
  ): Promise<Vendor> {
    const current = await this.repository.findById(id, companyId);
    if (!current) {
      throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    }
    if (isSupplierManaged(current)) {
      // Eski uygulama formun tamamını gönderir: değişmeyen alan sorun değil. KDV yalnızca kendi kataloğunda yazılır
      const locked = isLinkedSupplier(current) && vatRate !== undefined ? { ...updates, vatRate } : updates;
      if (hasChanges(locked, current)) {
        throw new AppError(403, "Vendor details are managed by the supplier", "SUPPLIER_MANAGED");
      }
      updates = {};
    }

    // Formda boşaltılan alan (undefined) kayıttan da silinir.
    const set: Partial<Vendor> = {};
    const unset: string[] = [];
    for (const [field, value] of Object.entries(updates)) {
      if (value === undefined) unset.push(field);
      else (set as Record<string, unknown>)[field] = value;
    }
    if (vatRate === null) unset.push("vatRate");
    else if (vatRate !== undefined) set.vatRate = vatRate;

    const updated = await this.repository.setFields(id, set, unset, companyId);

    if (!updated) {
      throw new AppError(500, "Failed to update vendor", "UPDATE_FAILED");
    }

    return updated;
  }

  /**
   * Delete vendor in company's database (cascade deletes products and documents in company DB)
   */
  async deleteVendor(companyId: string, id: string): Promise<void> {
    const exists = await this.repository.exists(id, companyId);
    if (!exists) {
      throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    }

    // Delete vendor and cascade delete related data from company database
    await Promise.all([
      this.repository.delete(id, companyId),
      this.productRepository.deleteByVendorId(id, companyId),
      this.documentRepository.deleteByVendorId(id, companyId),
    ]);

    logger.info("Vendor deleted from company database with cascade", { vendorId: id, companyId });
  }

  // ========== GLOBAL VENDOR OPERATIONS (FOR MANAGEMENT/SUDO) ==========

  async listAllGlobalVendors(): Promise<Vendor[]> {
    return await this.repository.findAll();
  }

  // ========== PRICE RATE MANAGEMENT ==========

  /**
   * Get price rates for all vendors in company's database
   */
  async getPriceRatesForCompany(companyId: string): Promise<VendorPriceRate[]> {
    const vendors = await this.repository.findAll(companyId);

    if (vendors.length === 0) {
      return [];
    }

    const objectIds = vendors.map((v) => new ObjectId(v._id));
    return await this.priceRateRepository.findByVendorIds(companyId, objectIds);
  }

  /**
   * Bulk update price rates (admin/sudo only)
   */
  async updatePriceRates(companyId: string, role: UserRole, rates: VendorPriceRate[]): Promise<void> {
    if (!isAdmin(role)) {
      throw new AppError(403, "Only admin users can perform this operation", "FORBIDDEN");
    }

    await this.priceRateRepository.bulkUpsert(companyId, rates);
  }

  // ========== DOCUMENT MANAGEMENT ==========

  /**
   * Upload a document for a vendor in company database
   */
  async uploadDocument(
    companyId: string,
    vendorId: string,
    uploaderId: string,
    uploaderName: string,
    file: {
      filename: string;
      mimeType: string;
      data: Buffer;
      title?: string;
      description?: string;
    }
  ): Promise<VendorDocumentMetadata> {
    const vendorExists = await this.repository.exists(vendorId, companyId);
    if (!vendorExists) {
      throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    }

    // Validate mime type
    if (!ALLOWED_DOCUMENT_MIME_TYPES.includes(file.mimeType as any)) {
      throw new AppError(400, "Invalid file type. Only PDF and Excel files are allowed.", "INVALID_FILE_TYPE");
    }

    const documentData: Omit<VendorDocument, "_id" | "vendorId"> = {
      title: file.title || file.filename,
      description: file.description || "",
      uploadedAt: Timestamp.now(),
      uploaderId,
      uploaderName,
      filename: file.filename,
      mimeType: file.mimeType as any,
      size: file.data.length,
      data: new Binary(file.data),
    };

    const created = await this.documentRepository.create(documentData as any, vendorId, companyId);

    // Return metadata without binary data
    const { data, ...metadata } = created;
    return metadata;
  }

  /**
   * Get latest document for a vendor (from company database)
   */
  async getLatestDocument(companyId: string, vendorId: string): Promise<{ metadata: VendorDocumentMetadata; buffer: Buffer } | null> {
    const document = await this.documentRepository.findLatestByVendorId(vendorId, companyId);

    if (!document) {
      return null;
    }

    const { data, ...metadata } = document;
    return {
      metadata,
      buffer: Buffer.from(data.buffer),
    };
  }

  /**
   * Get latest document metadata for a vendor (from company database)
   */
  async getLatestDocumentMetadata(companyId: string, vendorId: string): Promise<VendorDocumentMetadata | null> {
    return await this.documentRepository.findLatestMetadataByVendorId(vendorId, companyId);
  }

  /**
   * Get all documents for a vendor (for management / global)
   */
  async getAllDocuments(role: UserRole, vendorId: string, companyId?: string): Promise<VendorDocumentMetadata[]> {
    return await this.documentRepository.findAllByVendorId(vendorId, companyId);
  }

  /**
   * Get document binary for download
   */
  async getDocumentData(documentId: string, companyId?: string): Promise<{ metadata: VendorDocumentMetadata; buffer: Buffer }> {
    const document = await this.documentRepository.findById(documentId, companyId);

    if (!document) {
      throw new AppError(404, "Document not found", "DOCUMENT_NOT_FOUND");
    }

    const { data, ...metadata } = document;
    return {
      metadata,
      buffer: Buffer.from(data.buffer),
    };
  }

  /**
   * Delete a document
   */
  async deleteDocument(documentId: string, companyId?: string): Promise<void> {
    const deleted = await this.documentRepository.delete(documentId, companyId);
    if (!deleted) {
      throw new AppError(404, "Document not found", "DOCUMENT_NOT_FOUND");
    }

    logger.info("Vendor document deleted", { documentId, companyId });
  }
}

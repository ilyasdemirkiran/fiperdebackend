import { ProductRepository, type ProductListRow } from "@/repositories/product.repository";
import { VendorRepository } from "@/repositories/vendor.repository";
import { VendorPriceRateRepository } from "@/repositories/vendor-price-rate.repository";
import { ProductCategoryService } from "@/services/product-category.service";
import type { Product } from "@/types/vendor/product/product";
import { hasChanges } from "@/services/vendor-sync";
import { assertAcceptsProducts } from "@/services/supplier-managed";
import { isSupplierManaged, type Vendor } from "@/types/vendor/vendor";
import { ProductPhotoService } from "@/services/product-photo.service";
import { AppError } from "@/middleware/error-handler";
import { logger } from "@/utils/logger";
import { Timestamp } from "firebase-admin/firestore";
import { ObjectId } from "mongodb";

/**
 * Liste uçlarının (`/products/list/all`, `/products/vendor/:id`) yanıt satırı. Boş açıklama ve fiyat oranı
 * uygulanmayan ürünün `priceWithRate`'i yazılmaz: istemci `salePrice ?? priceWithRate ?? price` okur, sonuç aynıdır.
 */
export type ProductListItem = Pick<Product, "_id" | "name" | "code" | "price" | "currency" | "salePrice" | "vatRate" | "vendorId" | "description" | "categoryId"> & {
  priceWithRate?: number;
  /** Ürünü tedarikçi firma güncelliyor: ad, kod, grup, alış fiyatı, para birimi, açıklama ve tedarikçi değiştirilemez */
  locked?: true;
  /** Fotoğraf kimlikleri; fotoğrafı yoksa yazılmaz */
  photos?: string[];
};

const isManagedRow = (row: ProductListRow, managedVendorIds: Set<string>) =>
  !!row.sourceProductId && !!row.vendorId && managedVendorIds.has(String(row.vendorId));

const toListItem = (row: ProductListRow, rateMap: Map<string, number>, managedVendorIds: Set<string>): ProductListItem => {
  const item: ProductListItem = { _id: row._id, name: row.name, code: row.code, price: row.price, currency: row.currency };
  if (row.salePrice != null) item.salePrice = row.salePrice;
  if (row.vatRate != null) item.vatRate = row.vatRate;
  if (row.vendorId) item.vendorId = row.vendorId;
  if (row.description) item.description = row.description;
  if (row.categoryId) item.categoryId = row.categoryId;
  if (isManagedRow(row, managedVendorIds)) item.locked = true;
  const rate = row.vendorId ? (rateMap.get(String(row.vendorId)) ?? 0) : 0;
  const priceWithRate = parseFloat((row.price * (1 + rate / 100)).toFixed(2));
  if (priceWithRate !== row.price) item.priceWithRate = priceWithRate;
  return item;
};

/**
 * Karekodda yazan kimlik. Tedarikçiden gelen üründe tedarikçinin ürününün kimliğidir (etiket iki tarafta aynı),
 * bağlantı bitse de değişmez.
 */
const productQrId = (product: Product & { vendor?: Vendor }): string =>
  product.sourceProductId && product.vendor?.supplierLink ? product.sourceProductId : String(product._id);

export class ProductService {
  private repository: ProductRepository;
  private vendorRepository: VendorRepository;
  private priceRateRepository: VendorPriceRateRepository;
  private categoryService: Pick<ProductCategoryService, "assertExists">;

  private photoService: Pick<ProductPhotoService, "list" | "listByProduct">;

  constructor(
    repository?: ProductRepository,
    vendorRepository?: VendorRepository,
    priceRateRepository?: VendorPriceRateRepository,
    categoryService?: Pick<ProductCategoryService, "assertExists">,
    photoService?: Pick<ProductPhotoService, "list" | "listByProduct">
  ) {
    this.repository = repository ?? new ProductRepository();
    this.vendorRepository = vendorRepository ?? new VendorRepository();
    this.priceRateRepository = priceRateRepository ?? new VendorPriceRateRepository();
    this.categoryService = categoryService ?? new ProductCategoryService();
    this.photoService = photoService ?? new ProductPhotoService();
  }

  /**
   * Build a vendorId → rate map for a company's vendors.
   * Vendors without an explicit rate entry default to 0.
   */
  private async buildRateMap(companyId: string, vendorIds: string[]): Promise<Map<string, number>> {
    if (vendorIds.length === 0) return new Map();
    const objectIds = vendorIds.map((id) => new ObjectId(id));
    const rates = await this.priceRateRepository.findByVendorIds(companyId, objectIds);
    const map = new Map<string, number>();
    for (const r of rates) {
      map.set(r.vendorId.toHexString(), r.rate);
    }
    return map;
  }

  /**
   * Apply priceWithRate to a list of enriched products using the rate map.
   */
  private applyRates(
    products: (Product & { vendor?: Vendor })[],
    rateMap: Map<string, number>
  ): Product[] {
    return products.map((p) => {
      const vendorHex = p.vendorId ? (p.vendorId.toHexString?.() ?? p.vendorId.toString?.() ?? "") : "";
      const rate = vendorHex ? (rateMap.get(vendorHex) ?? 0) : 0;
      return {
        ...p,
        priceWithRate: parseFloat((p.price * (1 + rate / 100)).toFixed(2)),
        ...(p.sourceProductId && isSupplierManaged(p.vendor) && { locked: true }),
      } as Product;
    });
  }

  /**
   * List all products for a company from its own database with vendor joined and price rates applied
   */
  async listProductsForCompany(companyId: string): Promise<Product[]> {
    const [products, vendors] = await Promise.all([
      this.repository.findEnrichedAll(companyId),
      this.vendorRepository.findAll(companyId),
    ]);

    if (products.length === 0) {
      return [];
    }

    const vendorIds = vendors.map((v) => v._id!.toString());
    const rateMap = await this.buildRateMap(companyId, vendorIds);

    return this.applyRates(products, rateMap);
  }

  /**
   * Firmanın tüm ürünleri, liste alanlarıyla ve fiyat oranı uygulanmış (ürünler sayfası, teklife ürün ekleme).
   * Ürünler ve oranlar paralel tek sorguda; tedarikçi belgeleri okunmaz (silinen tedarikçinin ürünleri de silinir).
   */
  async listAllProductsForCompany(companyId: string): Promise<ProductListItem[]> {
    const [rows, rates, managedVendorIds] = await Promise.all([
      this.repository.findAllForList(companyId),
      this.priceRateRepository.findAll(companyId),
      this.vendorRepository.findSupplierManagedIds(companyId),
    ]);
    const rateMap = new Map(rates.map((r) => [String(r.vendorId), r.rate]));
    return await this.toListItems(companyId, rows, rateMap, managedVendorIds);
  }

  /** Bağlı tedarikçinin ürününde fotoğraflar tedarikçinin kataloğundan, öbürlerinde firmanınkilerden gelir */
  private async toListItems(
    companyId: string,
    rows: ProductListRow[],
    rateMap: Map<string, number>,
    managedVendorIds: Set<string>,
    ownIds?: string[]
  ): Promise<ProductListItem[]> {
    const sourceIds = rows.filter((row) => isManagedRow(row, managedVendorIds)).map((row) => row.sourceProductId!);
    const [own, supplier] = await Promise.all([
      this.photoService.listByProduct(companyId, ownIds),
      this.photoService.listByProduct(undefined, sourceIds),
    ]);
    return rows.map((row) => {
      const item = toListItem(row, rateMap, managedVendorIds);
      const photos = item.locked ? supplier.get(row.sourceProductId!) : own.get(String(row._id));
      return photos ? { ...item, photos } : item;
    });
  }

  /**
   * Create a product in company's database (vendorId is optional)
   */
  async createProduct(
    companyId: string,
    data: {
      name: string;
      /** Boş / null: kodsuz ürün */
      code?: string | null;
      price: number;
      currency: "TRY" | "USD" | "EUR";
      vendorId?: string;
      description?: string;
      categoryId?: string | null;
      salePrice?: number | null;
      vatRate?: number | null;
    }
  ): Promise<Product> {
    let vendorName: string | undefined;
    if (data.categoryId) await this.categoryService.assertExists(companyId, data.categoryId);

    // Verify vendor exists in company database if vendorId is provided
    if (data.vendorId) {
      const vendor = await this.vendorRepository.findById(data.vendorId, companyId);
      if (!vendor) {
        throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
      }
      assertAcceptsProducts(vendor);
      vendorName = vendor.name;
    }

    const productData: Omit<Product, "_id" | "vendorId"> & { vendorName?: string } = {
      name: data.name,
      ...(data.code && { code: data.code }),
      price: data.price,
      currency: data.currency,
      ...(data.salePrice != null && { salePrice: data.salePrice }),
      ...(data.vatRate != null && { vatRate: data.vatRate }),
      vendorName,
      description: data.description,
      ...(data.categoryId && { categoryId: data.categoryId }),
      createdAt: Timestamp.now(),
    };

    return await this.repository.create(productData as any, data.vendorId, companyId);
  }

  /**
   * Get single product from company database
   */
  async getProduct(companyId: string, id: string): Promise<Product> {
    const product = ObjectId.isValid(id) ? await this.repository.findEnrichedById(id, companyId) : null;

    if (!product) {
      throw new AppError(404, "Product not found", "PRODUCT_NOT_FOUND");
    }

    const vendorHex = product.vendorId ? (product.vendorId.toHexString?.() ?? product.vendorId.toString?.() ?? "") : "";
    const rateMap = vendorHex ? await this.buildRateMap(companyId, [vendorHex]) : new Map();
    const enriched = this.applyRates([product], rateMap)[0]!;
    const productId = String(product._id);
    const photos = await this.photoService.list(
      enriched.locked ? { productId: product.sourceProductId! } : { productId, companyId }
    );
    return { ...enriched, qrId: productQrId(product), photos };
  }

  /** Okutulan karekodun firmadaki ürünü; yoksa `null` */
  async findByQrId(companyId: string, qrId: string): Promise<Product | null> {
    const product = ObjectId.isValid(qrId) ? await this.repository.findByQrId(qrId, companyId) : null;
    return product ? await this.getProduct(companyId, String(product._id)) : null;
  }

  /**
   * Bir tedarikçinin ürünleri, liste alanlarıyla ve fiyat oranı uygulanmış (tedarikçi detayı)
   */
  async listProductsByVendor(companyId: string, vendorId: string): Promise<ProductListItem[]> {
    const rows = await this.repository.findByVendorIdForList(vendorId, companyId);
    if (rows.length === 0) return [];
    const [rateMap, managedVendorIds] = await Promise.all([
      this.buildRateMap(companyId, [vendorId]),
      this.vendorRepository.findSupplierManagedIds(companyId),
    ]);
    return await this.toListItems(companyId, rows, rateMap, managedVendorIds, rows.map((row) => String(row._id)));
  }

  private async assertNotSupplierManaged(companyId: string, product: Product): Promise<void> {
    if (!product.sourceProductId || !product.vendorId) return;
    if (isSupplierManaged(await this.vendorRepository.findById(product.vendorId.toString(), companyId))) {
      throw new AppError(403, "Product is managed by the supplier", "SUPPLIER_MANAGED");
    }
  }

  /**
   * Update product in company database
   */
  async updateProduct(
    companyId: string,
    id: string,
    { code, categoryId, salePrice, vatRate, vendorId, description, ...updates }: Partial<Pick<Product, "name" | "price" | "currency">> & {
      /** null / boş: tedarikçiden çıkar; alan yoksa tedarikçi değişmez */
      vendorId?: string | ObjectId | null;
      /** null / boş: açıklamayı sil; alan yoksa açıklama değişmez */
      description?: string | null;
      /** null / boş: kodu sil; alan yoksa kod değişmez */
      code?: string | null;
      /** null / boş: gruptan çıkar; alan yoksa grup değişmez (grubu bilmeyen eski uygulama) */
      categoryId?: string | null;
      /** null: kaldır (fiyat oranı / tedarikçinin KDV'si geçer); alan yoksa değişmez (bu alanları bilmeyen eski uygulama) */
      salePrice?: number | null;
      vatRate?: number | null;
    }
  ): Promise<Product> {
    const current = await this.repository.findById(id, companyId);
    if (!current) {
      throw new AppError(404, "Product not found", "PRODUCT_NOT_FOUND");
    }
    // Eski uygulama formun tamamını gönderir: değişmeyen kilitli alan sorun değil
    const shared = { ...updates, ...(code !== undefined && { code }), ...(description !== undefined && { description }), ...(vendorId !== undefined && { vendorId }), ...(categoryId !== undefined && { categoryId }) };
    if (hasChanges(shared, current)) await this.assertNotSupplierManaged(companyId, current);

    let vendorName: string | undefined;
    if (vendorId) {
      const vendor = await this.vendorRepository.findById(vendorId.toString(), companyId);
      if (!vendor) {
        throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
      }
      // Eski uygulama değişmeyen tedarikçiyi de gönderir: yalnızca taşıma reddedilir
      if (String(vendorId) !== String(current.vendorId ?? "")) assertAcceptsProducts(vendor);
      vendorName = vendor.name;
    }

    if (categoryId) await this.categoryService.assertExists(companyId, categoryId);

    const updatePayload: any = {
      ...updates,
      ...(code && { code }),
      ...(description && { description }),
      ...(categoryId && { categoryId }),
      ...(salePrice != null && { salePrice }),
      ...(vatRate != null && { vatRate }),
      updatedAt: Timestamp.now(),
    };
    const unset: (keyof Product)[] = [];
    if (code !== undefined && !code) unset.push("code");
    if (description !== undefined && !description) unset.push("description");
    if (categoryId !== undefined && !categoryId) unset.push("categoryId");
    if (salePrice === null) unset.push("salePrice");
    if (vatRate === null) unset.push("vatRate");
    if (vendorId) {
      updatePayload.vendorId = new ObjectId(vendorId.toString());
      updatePayload.vendorName = vendorName;
    } else if (vendorId !== undefined) {
      unset.push("vendorId", "vendorName");
    }

    // Başka tedarikçiye taşınan ürün artık eski kaynağının kopyası değildir
    if (vendorId !== undefined && current.sourceProductId && String(vendorId ?? "") !== String(current.vendorId ?? "")) {
      unset.push("sourceProductId");
    }

    const updated = await this.repository.update(id, updatePayload, companyId, unset);

    if (!updated) {
      throw new AppError(500, "Failed to update product", "UPDATE_FAILED");
    }

    return updated;
  }

  /**
   * Delete product in company database
   */
  async deleteProduct(companyId: string, id: string): Promise<void> {
    const current = await this.repository.findById(id, companyId);
    if (!current) {
      throw new AppError(404, "Product not found", "PRODUCT_NOT_FOUND");
    }
    await this.assertNotSupplierManaged(companyId, current);

    const deleted = await this.repository.delete(id, companyId);

    if (!deleted) {
      throw new AppError(500, "Failed to delete product", "DELETE_FAILED");
    }

    logger.info("Product deleted successfully", { productId: id, companyId });
  }
}

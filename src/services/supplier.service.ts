import {isDeepStrictEqual} from "node:util";
import {Timestamp} from "firebase-admin/firestore";
import {ObjectId} from "mongodb";
import {AppError} from "@/middleware/error-handler";
import {runExclusive} from "@/middleware/serialize-writes";
import {CompanyRepository} from "@/repositories/company.repository";
import {ProductRepository} from "@/repositories/product.repository";
import {
  dealerKey,
  isDuplicateKeyError,
  OPEN_LINK_STATUSES,
  phoneKey,
  type StoredSupplierLink,
  SupplierLinkRepository,
} from "@/repositories/supplier-link.repository";
import {applicationKey, type StoredSupplierApplication, SupplierApplicationRepository} from "@/repositories/supplier-application.repository";
import {UserRepository} from "@/repositories/user.repository";
import {VendorDocumentRepository} from "@/repositories/vendor-document.repository";
import {VendorRepository} from "@/repositories/vendor.repository";
import {applyPriceRule, productsBelowZero} from "@/services/supplier-price";
import {type PhotoSize, ProductPhotoService} from "@/services/product-photo.service";
import {findMergeCandidate, SupplierSyncService} from "@/services/supplier-sync.service";
import {sameVendorName} from "@/services/vendor-sync";
import type {Company} from "@/types/company/company";
import {normalizePhoneNumber} from "@/types/phone_number";
import {timestampSchema} from "@/types/timestamp";
import type {SupplierApplication} from "@/types/supplier/supplier_application";
import type {PriceRule, SupplierLink} from "@/types/supplier/supplier_link";
import {type FIUser, isAdmin} from "@/types/user/fi_user";
import type {Product} from "@/types/vendor/product/product";
import type {ProductCategoryAssignment} from "@/types/vendor/product/product_category";
import type {Vendor} from "@/types/vendor/vendor";
import {logger} from "@/utils/logger";

export type CatalogProduct = Pick<Product, "name" | "price" | "currency"> & {
  code?: string | null;
  description?: string | null;
  /** null / boş: grupsuz; güncellemede alan yoksa grup değişmez */
  categoryId?: string | null;
};
type CatalogInfo = Pick<Vendor, "name" | "phone" | "city" | "district" | "address" | "description">;

/** Tedarikçinin gördüğü perdeci satırı. Perdecinin kimliği ve başka hiçbir verisi yazılmaz. */
export interface DealerRow {
  _id: string;
  label: string;
  phone: string;
  /** Perdeci kabul ettikten sonra kayıtlı firma adı */
  companyName?: string;
  status: "pending" | "awaiting_approval" | "active" | "ended";
  /** Perdeci daveti reddetti. Durum "pending" kalır: yeni durumu tanımayan eski uygulama bozulmasın */
  rejected?: true;
  rule: PriceRule;
  syncFailed: boolean;
  catalogId: string;
  catalogName: string;
  /** Aynı perdecinin farklı kataloglara ait satırlarında aynıdır */
  dealerId: string;
}

/** Perdecinin gördüğü davet. Fark yazılmaz. */
export interface SupplierInvite {
  _id: string;
  supplierName: string;
  status: "pending" | "awaiting_approval";
  /** Firmada aynı adlı kayıt var: kabul ederken "birleştir / ayrı ekle" seçilmeli */
  hasSameNameVendor: boolean;
}

/** Tedarikçinin gördüğü başvuru; kabul edilmiş davetteki kadar bilgi taşır */
export interface DealerApplicationRow {
  _id: string;
  companyName: string;
  phone: string;
  /** Bu perdeciyle süren davet ve bağlantılar: onay penceresinde işaretli gelir */
  links: Pick<DealerRow, "catalogId" | "status" | "rejected" | "rule">[];
}

/** Perdecinin kendi başvurusu. Numaranın tedarikçiye ait olup olmadığı yazılmaz. */
export interface MyApplicationRow {
  _id: string;
  phone: string;
  status: "pending" | "approved" | "rejected";
  createdAt: Timestamp;
}

/** Yanıtlanmış başvuru perdecinin listesinde bu kadar durur */
const ANSWERED_APPLICATION_MS = 30 * 24 * 60 * 60 * 1000;

const VISIBLE_STATUSES: SupplierLink["status"][] = [...OPEN_LINK_STATUSES, "ended"];

/** Bir tedarikçinin en fazla katalog sayısı */
const MAX_CATALOGS = 20;
/** Liste fiyatının üst sınırı */
export const MAX_LIST_PRICE = 1_000_000_000;
const toCents = (price: number) => Math.round(price * 100);

const notFound = () => new AppError(404, "Not found", "SUPPLIER_RECORD_NOT_FOUND");
const alreadyInvited = () => new AppError(400, "This number is already invited", "ALREADY_INVITED");
const applicationClosed = () => new AppError(400, "Application is no longer pending", "APPLICATION_NOT_PENDING");
const inviteClosed = () => new AppError(400, "Invite is no longer valid", "INVITE_NOT_PENDING");

/** Tedarikçi firma ile perdeciler: katalog, davet, onay, fiyat farkı ve bağlantının bitmesi. */
export class SupplierService {
  constructor(
    private readonly links: SupplierLinkRepository = new SupplierLinkRepository(),
    private readonly vendors: VendorRepository = new VendorRepository(),
    private readonly products: ProductRepository = new ProductRepository(),
    private readonly companies: CompanyRepository = new CompanyRepository(),
    private readonly users: UserRepository = new UserRepository(),
    private readonly documents: VendorDocumentRepository = new VendorDocumentRepository(),
    private readonly sync: SupplierSyncService = new SupplierSyncService(),
    private readonly photos: ProductPhotoService = new ProductPhotoService(),
    private readonly applications: SupplierApplicationRepository = new SupplierApplicationRepository()
  ) {}

  // ========== TEDARİKÇİLİK (yönetim paneli) ==========

  /**
   * `catalogOnly` gönderilmezse görünüm değişmez; tedarikçilik kapanınca kalkar.
   * `catalogName` perdecilerin gördüğü addır; gönderilmezse yeni katalog firma adını alır, var olanın adı değişmez.
   * Birden çok kataloğu olan firma yeniden tedarikçi yapılınca hepsi açılır, ad ilk kataloğa yazılır.
   */
  async setSupplier(companyId: string, isSupplier: boolean, catalogOnly?: boolean, catalogName?: string): Promise<Company> {
    const company = await this.companies.findById(companyId);
    if (!company) throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    if (isSupplier && company.isDemo) throw new AppError(400, "Demo company cannot be a supplier", "DEMO_COMPANY");

    if (isSupplier) await this.openCatalogs(companyId, company.name, catalogName);
    const updated = await this.companies.update(
      companyId,
      {isSupplier, ...(isSupplier && catalogOnly !== undefined && {catalogOnly})},
      isSupplier ? [] : ["catalogOnly"]
    );
    if (!isSupplier) await this.closeAllLinks(companyId);
    // Açık uygulamalarda menü bir sonraki heartbeat'te güncellensin
    await this.companies.bumpCatalogVersion(companyId);
    logger.info("Company supplier status updated", {companyId, isSupplier, catalogOnly});
    return updated!;
  }

  /** İlk katalog bir kez açılır; tedarikçilik yeniden açılınca var olan kataloglar geri gelir */
  private async openCatalogs(companyId: string, companyName: string, catalogName?: string): Promise<void> {
    const existing = await this.vendors.findAllByOwnerCompanyId(companyId);
    const first = existing[0];
    if (!first) {
      await this.openCatalog(companyId, catalogName ?? companyName);
      return;
    }
    if (catalogName && catalogName !== first.name) {
      this.assertNameIsFree(existing, catalogName, first);
      await this.vendors.setFields(first._id!.toString(), {name: catalogName}, []);
      await this.sync.requestVendorSync(first._id!.toString());
    }
    for (const vendor of existing) await this.linkOwnCompany(companyId, vendor);
  }

  private async openCatalog(companyId: string, name: string): Promise<Vendor> {
    const vendor = await this.vendors.create({name, ownerCompanyId: companyId, copiedToCompanyIds: [], createdAt: Timestamp.now()});
    await this.linkOwnCompany(companyId, vendor);
    return vendor;
  }

  /** Tedarikçinin kendi firması da kataloğun liste fiyatlı bir kopyasını alır (kendi teklifleri için) */
  private async linkOwnCompany(companyId: string, vendor: Vendor): Promise<void> {
    const vendorId = vendor._id!.toString();
    try {
      const own = await this.links.create({
        vendorId,
        supplierCompanyId: companyId,
        dealerCompanyId: companyId,
        invitedPhone: "",
        dealerLabel: vendor.name,
        status: "active",
        rule: {type: "none"},
        own: true,
        openDealerKey: dealerKey(vendorId, companyId),
        createdAt: Timestamp.now(),
      });
      await this.sync.requestLinkSync(own);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error; // zaten açık
    }
  }

  private async closeAllLinks(supplierCompanyId: string): Promise<void> {
    for (const vendor of await this.vendors.findAllByOwnerCompanyId(supplierCompanyId)) await this.closeCatalogLinks(vendor);
  }

  private async closeCatalogLinks(vendor: Vendor): Promise<void> {
    for (const link of await this.links.findByVendorId(vendor._id!.toString(), OPEN_LINK_STATUSES)) await this.closeLink(link);
  }

  /** Açık bağlantıyı durumuna göre kapatır: bağlıysa biter, davetse iptal olur */
  private async closeLink(link: StoredSupplierLink): Promise<void> {
    if (link.status === "active") {
      await this.sync.endLink(link);
      return;
    }
    if (await this.links.changeStatus(link._id, link.status, "cancelled")) await this.notifyInvitee(link);
  }

  /** Bağlı perdeci sayısı (kendi kopyası hariç); birden çok kataloğa bağlı perdeci bir sayılır */
  async countActiveDealers(supplierCompanyId: string): Promise<number> {
    const catalogs = await this.vendors.findAllByOwnerCompanyId(supplierCompanyId);
    const links = await Promise.all(catalogs.map((vendor) => this.dealerLinks(vendor, ["active"])));
    return new Set(links.flat().map((link) => link.dealerCompanyId)).size;
  }

  /** Firma silinmeden önce: perdeciyse bağlantıları biter; tedarikçiyse kataloğu da silinir */
  async handleCompanyDeletion(companyId: string): Promise<void> {
    for (const link of await this.links.findByDealer(companyId, ["awaiting_approval", "active"])) {
      if (link.status === "active") await this.sync.endLink(link);
      else await this.links.changeStatus(link._id, "awaiting_approval", "ended");
      await this.companies.bumpCatalogVersion(link.supplierCompanyId);
    }
    for (const application of await this.applications.findByDealer(companyId)) {
      if (application.status === "pending") await this.applications.close(application._id, "cancelled");
    }
    for (const vendor of await this.vendors.findAllByOwnerCompanyId(companyId)) {
      await this.closeCatalogLinks(vendor);
      await this.deleteVendorData(vendor._id!.toString());
    }
  }

  private async deleteVendorData(vendorId: string, companyId?: string): Promise<void> {
    await this.vendors.delete(vendorId, companyId);
    await this.products.deleteByVendorId(vendorId, companyId);
    await this.documents.deleteByVendorId(vendorId, companyId);
  }

  // ========== KATALOĞUM ==========

  /** Tedarikçi uçlarının kapısı: tedarikçi firmanın yöneticisi değilse 403. İlk açılan katalog başta. */
  async requireCatalogs(user: FIUser): Promise<Vendor[]> {
    const company = user.companyId && isAdmin(user.role) ? await this.companies.findById(user.companyId) : null;
    if (!company?.isSupplier) throw new AppError(403, "Only supplier admins can do this", "SUPPLIER_ONLY");
    const catalogs = await this.vendors.findAllByOwnerCompanyId(user.companyId!);
    if (catalogs.length === 0) throw notFound();
    return catalogs;
  }

  /** Kimlik gönderilmezse (eski uygulama) ilk katalog; başkasının kataloğu 404 */
  pickCatalog(catalogs: Vendor[], catalogId?: string): Vendor {
    const vendor = catalogId ? catalogs.find((item) => String(item._id) === catalogId) : catalogs[0];
    if (!vendor) throw notFound();
    return vendor;
  }

  async catalogOfProduct(catalogs: Vendor[], productId: string): Promise<Vendor> {
    const product = ObjectId.isValid(productId) ? await this.products.findById(productId) : null;
    if (!product?.vendorId) throw notFound();
    return this.pickCatalog(catalogs, String(product.vendorId));
  }

  async catalogOfLink(catalogs: Vendor[], linkId: string): Promise<Vendor> {
    const link = ObjectId.isValid(linkId) ? await this.links.findById(linkId) : null;
    if (!link) throw notFound();
    return this.pickCatalog(catalogs, link.vendorId);
  }

  private assertNameIsFree(catalogs: Vendor[], name: string, except?: Vendor): void {
    if (catalogs.some((vendor) => vendor !== except && sameVendorName(vendor.name, name))) {
      throw new AppError(409, "You already have a catalog with this name", "CATALOG_NAME_TAKEN");
    }
  }

  async createCatalog(user: FIUser, name: string): Promise<{_id: string; name: string}> {
    return await runExclusive(`catalogs:${user.companyId}`, async () => {
      const catalogs = await this.requireCatalogs(user);
      if (catalogs.length >= MAX_CATALOGS) throw new AppError(400, "Too many catalogs", "TOO_MANY_CATALOGS");
      this.assertNameIsFree(catalogs, name);
      const vendor = await this.openCatalog(user.companyId!, name);
      return {_id: String(vendor._id), name: vendor.name};
    });
  }

  /**
   * Kataloğu ürünleriyle siler, son katalog silinmez. Bağlı perdecilerde ürünler son fiyatlarıyla kalır;
   * tedarikçinin kendi firmasındaki kopya da kalkar.
   */
  async deleteCatalog(user: FIUser, catalogId: string): Promise<void> {
    await runExclusive(`catalogs:${user.companyId}`, async () => {
      const catalogs = await this.requireCatalogs(user);
      const vendor = this.pickCatalog(catalogs, catalogId);
      if (catalogs.length === 1) throw new AppError(400, "The last catalog cannot be deleted", "LAST_CATALOG");
      const companyId = user.companyId!;
      await this.closeCatalogLinks(vendor);
      const own = await this.vendors.findBySourceVendorId(catalogId, companyId);
      if (own) await this.deleteVendorData(own._id!.toString(), companyId);
      await this.deleteVendorData(catalogId);
      await this.companies.bumpCatalogVersion(companyId);
      logger.info("Supplier catalog deleted", {companyId, catalogId});
    });
  }

  async getCatalog(vendor: Vendor, catalogs: Vendor[]) {
    const vendorId = vendor._id!.toString();
    const [products, dealers] = await Promise.all([this.products.findByVendorId(vendorId), this.dealerLinks(vendor, ["active"])]);
    const photos = await this.photos.listByProduct(undefined, products.map((product) => String(product._id)));
    const {_id, name, phone, city, district, address, description} = vendor;
    return {
      catalogs: catalogs.map((catalog) => ({_id: String(catalog._id), name: catalog.name})),
      info: {_id: String(_id), name, phone, city, district, address, description},
      products: products.map((product) => {
        const photoIds = photos.get(String(product._id));
        return {...toCatalogProduct(product), ...(photoIds && {photos: photoIds})};
      }),
      activeDealerCount: dealers.length,
    };
  }

  async updateInfo(vendor: Vendor, info: CatalogInfo, catalogs: Vendor[]): Promise<void> {
    this.assertNameIsFree(catalogs, info.name, vendor);
    const vendorId = vendor._id!.toString();
    const set: Partial<Vendor> = {};
    const unset: string[] = [];
    for (const field of ["name", "phone", "city", "district", "address", "description"] as const) {
      if (info[field] === undefined) unset.push(field);
      else set[field] = info[field];
    }
    await this.vendors.setFields(vendorId, set, unset);
    await this.sync.requestVendorSync(vendorId);
  }

  /** Ürün detayı: karekod kimliği ürünün kendi kimliğidir, perdecilerdeki kopyada da aynıdır */
  async getProductDetail(vendor: Vendor, productId: string) {
    const product = await this.findOwnProduct(vendor, productId);
    const [photos, dealers] = await Promise.all([this.photos.list({productId}), this.dealerLinks(vendor, ["active"])]);
    return {product: {...toCatalogProduct(product), qrId: productId, photos}, activeDealerCount: dealers.length, catalogId: String(vendor._id)};
  }

  /** Karekoddaki ürün kullanıcının yönettiği katalogdaysa kimliği */
  async findCatalogProductId(user: FIUser, qrId: string): Promise<string | undefined> {
    if (!ObjectId.isValid(qrId) || !isAdmin(user.role)) return undefined;
    const [company, product] = await Promise.all([this.companies.findById(user.companyId!), this.products.findById(qrId)]);
    if (!company?.isSupplier || !product?.vendorId) return undefined;
    const catalogs = await this.vendors.findAllByOwnerCompanyId(user.companyId!);
    return catalogs.some((vendor) => String(vendor._id) === String(product.vendorId)) ? qrId : undefined;
  }

  async addPhoto(vendor: Vendor, productId: string, file: unknown): Promise<string> {
    await this.findOwnProduct(vendor, productId);
    const id = await this.photos.add({productId}, file);
    await this.sync.requestVendorSync(vendor._id!.toString()); // perdecilerde açık ürün detayı yenilensin
    return id;
  }

  async readPhoto(vendor: Vendor, productId: string, photoId: string, size: PhotoSize): Promise<Buffer> {
    await this.findOwnProduct(vendor, productId);
    return await this.photos.read({productId}, photoId, size);
  }

  async deletePhoto(vendor: Vendor, productId: string, photoId: string): Promise<void> {
    await this.findOwnProduct(vendor, productId);
    await this.photos.delete({productId}, photoId);
    await this.sync.requestVendorSync(vendor._id!.toString());
  }

  async addProducts(vendor: Vendor, products: CatalogProduct[]): Promise<number> {
    await this.assertPricesStayPositive(vendor, products);
    const vendorId = vendor._id!.toString();
    const now = Timestamp.now();
    const created = await this.products.bulkCreate(
      products.map(({name, code, price, currency, description, categoryId}) => ({
        name,
        price,
        currency,
        ...(code && {code}),
        ...(description && {description}),
        ...(categoryId && {categoryId}),
        vendorName: vendor.name,
        createdAt: now,
      })),
      vendorId
    );
    await this.sync.requestVendorSync(vendorId);
    return created.length;
  }

  async updateProduct(vendor: Vendor, productId: string, product: CatalogProduct): Promise<void> {
    await this.findOwnProduct(vendor, productId);
    await this.assertPricesStayPositive(vendor, [product]);
    const {name, code, price, currency, description, categoryId} = product;
    await this.products.update(
      productId,
      {
        name,
        price,
        currency,
        ...(code && {code}),
        ...(description && {description}),
        ...(categoryId && {categoryId}),
        updatedAt: Timestamp.now(),
      },
      undefined,
      [...(code ? [] : (["code"] as const)), ...(description ? [] : (["description"] as const)), ...(categoryId || categoryId === undefined ? [] : (["categoryId"] as const))]
    );
    await this.sync.requestVendorSync(vendor._id!.toString());
  }

  /** Katalog ürünlerini topluca gruba alır (null: gruptan çıkarır); değişen ürün sayısını döner */
  async assignCategories(vendor: Vendor, assignments: ProductCategoryAssignment[]): Promise<number> {
    const vendorId = vendor._id!.toString();
    const own = new Set((await this.products.findByVendorId(vendorId)).map((product) => String(product._id)));
    if (assignments.some(({productIds}) => productIds.some((id) => !own.has(id.toLowerCase())))) throw notFound();
    let count = 0;
    for (const {categoryId, productIds} of assignments) count += await this.products.setCategory(undefined, productIds, categoryId);
    await this.sync.requestVendorSync(vendorId);
    return count;
  }

  /**
   * Seçilen ürünlerin liste fiyatına indirim / zam uygular; değişen ürün sayısını döner. `products` ekranda görülen
   * fiyatları taşır: arada değişen fiyat ya da yinelenen istek reddedilir, fark iki kez uygulanmaz.
   */
  async adjustPrices(vendor: Vendor, products: {_id: string; price: number}[], rule: PriceRule): Promise<number> {
    const vendorId = vendor._id!.toString();
    return await runExclusive(`catalog-prices:${vendorId}`, async () => {
      const own = new Map((await this.products.findByVendorId(vendorId)).map((product) => [String(product._id), product]));
      // Harita: aynı ürün iki kez gönderilirse bir kez değişir
      const seen = new Map(products.map(({_id, price}) => [_id.toLowerCase(), price]));
      const selected = [...seen].map(([id, price]) => {
        const product = own.get(id);
        if (!product) throw notFound();
        return {product, isCurrent: toCents(product.price) === toCents(price)};
      });
      if (selected.some(({isCurrent}) => !isCurrent)) {
        throw new AppError(409, "Prices have changed in the meantime", "CATALOG_PRICES_CHANGED");
      }

      const current = selected.map(({product}) => product);
      const tooLow = productsBelowZero(current, rule);
      if (tooLow.length > 0) {
        throw new AppError(400, "Price rule is too low for some products", "RULE_PRICE_TOO_LOW", {products: tooLow.map((p) => p.name)});
      }
      const adjusted = current.map((product) => ({...product, price: applyPriceRule(product.price, product.currency, rule)}));
      if (adjusted.some((product) => product.price > MAX_LIST_PRICE)) throw new AppError(400, "List price is too high", "PRICE_TOO_HIGH");
      await this.assertPricesStayPositive(vendor, adjusted);

      const changed = adjusted.filter((product, index) => product.price !== current[index]!.price);
      if (changed.length === 0) return 0;
      const updatedAt = Timestamp.now();
      await this.products.bulkSetFields(changed.map(({_id, price}) => ({productId: String(_id), set: {price, updatedAt}, unset: []})));
      await this.sync.requestVendorSync(vendorId);
      return changed.length;
    });
  }

  async deleteProduct(vendor: Vendor, productId: string): Promise<void> {
    await this.findOwnProduct(vendor, productId);
    await this.products.delete(productId);
    await this.sync.requestVendorSync(vendor._id!.toString());
  }

  private async findOwnProduct(vendor: Vendor, productId: string): Promise<Product> {
    const product = ObjectId.isValid(productId) ? await this.products.findById(productId) : null;
    if (!product || String(product.vendorId) !== String(vendor._id)) throw notFound();
    return product;
  }

  /** Yeni liste fiyatı, açık davetler dahil hiçbir perdecide sıfıra düşmemeli */
  private async assertPricesStayPositive(vendor: Vendor, products: Pick<Product, "price" | "currency">[]): Promise<void> {
    const links = await this.dealerLinks(vendor, OPEN_LINK_STATUSES);
    const dealers = links.filter((link) => !isRejectedInvite(link) && productsBelowZero(products, link.rule).length > 0).map((link) => link.dealerLabel);
    if (dealers.length > 0) {
      throw new AppError(400, "List price is too low for some dealers", "PRICE_TOO_LOW_FOR_DEALERS", {dealers});
    }
  }

  // ========== PERDECİLERİM ==========

  private async dealerLinks(vendor: Vendor, statuses: SupplierLink["status"][]): Promise<StoredSupplierLink[]> {
    return (await this.links.findByVendorId(vendor._id!.toString(), statuses)).filter((link) => !link.own);
  }

  private async findOwnLink(vendor: Vendor, linkId: string): Promise<StoredSupplierLink> {
    const link = await this.links.findById(linkId);
    if (!link || link.own || link.vendorId !== String(vendor._id)) throw notFound();
    return link;
  }

  /** Bütün katalogların perdecileri; aynı perdecinin satırları aynı `dealerId`'yi taşır */
  async listDealers(catalogs: Vendor[]): Promise<DealerRow[]> {
    const catalogNames = new Map(catalogs.map((vendor) => [String(vendor._id), vendor.name]));
    const links = (await Promise.all(catalogs.map((vendor) => this.visibleLinks(vendor)))).flat();
    const companyIds = [...new Set(links.map((link) => link.dealerCompanyId).filter((id): id is string => !!id))];
    const companies = companyIds.length > 0 ? await this.companies.findByIds(companyIds) : [];
    const names = new Map(companies.map((company) => [company._id.toHexString(), company.name]));
    return groupByDealer(links).flatMap((group) => {
      const dealerId = group.map((link) => link._id.toHexString()).sort()[0]!;
      return group.map((link) =>
        toDealerRow(link, catalogNames.get(link.vendorId)!, dealerId, link.dealerCompanyId ? names.get(link.dealerCompanyId) : undefined)
      );
    });
  }

  /** Yeniden davet edilen perdecinin biten eski satırı gösterilmez */
  private async visibleLinks(vendor: Vendor): Promise<StoredSupplierLink[]> {
    const all = await this.dealerLinks(vendor, VISIBLE_STATUSES);
    return all.filter(
      (link, index) =>
        link.status !== "ended" ||
        !all.some(
          (other, otherIndex) => other !== link && (other.status !== "ended" || otherIndex > index) && isSameDealer(other, link)
        )
    );
  }

  /**
   * Perdeciyi bir ya da birden çok kataloğa davet eder; her katalog ayrı davettir, perdeci aynı firmanın olduğunu görmez.
   * Yanıt, numara kayıtlı olsa da olmasa da aynıdır: Fi-Perde kullandığı tedarikçiye belli edilmez.
   */
  async inviteDealer(input: {phone: string; label: string; catalogs: CatalogRule[]}): Promise<DealerRow> {
    const phone = normalizePhoneNumber(input.phone);
    if (!phone) throw new AppError(400, "Invalid phone number", "INVALID_PHONE_NUMBER");
    const user = await this.users.findByPhoneNumber(phone);
    if (user?.companyId && user.companyId === input.catalogs[0]!.vendor.ownerCompanyId) {
      throw new AppError(400, "Cannot invite your own company", "OWN_COMPANY");
    }
    // Önce hepsi denetlenir: biri geçersizse hiçbir davet oluşmaz
    for (const {vendor, rule} of input.catalogs) {
      await this.assertRuleKeepsPricesPositive(vendor, rule);
      const open = await this.dealerLinks(vendor, OPEN_LINK_STATUSES);
      if (open.some((link) => link.invitedPhone === phone && !isRejectedInvite(link))) throw alreadyInvited();
    }

    const rows: DealerRow[] = [];
    for (const {vendor, rule} of input.catalogs) {
      const vendorId = vendor._id!.toString();
      // Reddedilmiş davetin yerini yenisi alır
      for (const old of await this.dealerLinks(vendor, ["pending"])) {
        if (old.invitedPhone === phone && isRejectedInvite(old)) await this.links.changeStatus(old._id, "pending", "cancelled");
      }
      try {
        const link = await this.links.create({
          vendorId,
          supplierCompanyId: vendor.ownerCompanyId!,
          invitedPhone: phone,
          dealerLabel: input.label,
          status: "pending",
          rule,
          openPhoneKey: phoneKey(vendorId, phone),
          createdAt: Timestamp.now(),
        });
        rows.push(toDealerRow(link, vendor.name, link._id.toHexString()));
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error; // aynı anda gelen ikinci istek bu davetleri açtı
      }
    }
    if (rows.length === 0) throw alreadyInvited();
    if (user?.companyId) await this.companies.bumpCatalogVersion(user.companyId);
    return rows[0]!;
  }

  private async assertRuleKeepsPricesPositive(vendor: Vendor, rule: PriceRule): Promise<void> {
    const products = productsBelowZero(await this.products.findByVendorId(vendor._id!.toString()), rule).map((product) => product.name);
    if (products.length > 0) {
      throw new AppError(400, "Price rule makes some prices zero or negative", "RULE_PRICE_TOO_LOW", {products});
    }
  }

  async updateRule(vendor: Vendor, linkId: string, rule: PriceRule): Promise<void> {
    const link = await this.findOwnLink(vendor, linkId);
    await this.assertRuleKeepsPricesPositive(vendor, rule);
    if (!(await this.links.setRule(link._id, rule))) throw inviteClosed();
    await this.sync.requestLinkSync(link);
  }

  /**
   * Onay. Tedarikçi perdecinin göreceği katalogları da seçer (`selection`, bkz. `setDealerCatalogs`).
   * Seçim göndermeyen eski uygulama yalnızca bastığı bağlantıyı onaylar.
   */
  async approveDealer(catalogs: Vendor[], linkId: string, selection?: CatalogRule[]): Promise<void> {
    if (selection) return await this.setDealerCatalogs(catalogs, linkId, selection, true);
    const link = await this.findOwnLink(await this.catalogOfLink(catalogs, linkId), linkId);
    if (!(await this.links.changeStatus(link._id, "awaiting_approval", "active"))) throw inviteClosed();
    await this.sync.requestLinkSync(link);
    await this.answerApplicationOf(link, "approved");
  }

  /**
   * Perdecinin göreceği katalogları belirler, her biri kendi farkıyla. Seçim kesindir: seçilmeyen katalogda bağlantı
   * biter, bekleyen kabul reddedilir, yanıtlanmamış davet iptal olur (yoksa bağlı perdeci onu onaysız alırdı).
   * Seçilende bekleyen kabul onaylanır, bağlantı yoksa davet gider.
   */
  async setDealerCatalogs(catalogs: Vendor[], linkId: string, selection: CatalogRule[], isApproval = false): Promise<void> {
    const link = await this.findOwnLink(await this.catalogOfLink(catalogs, linkId), linkId);
    await runExclusive(`dealer-catalogs:${link.supplierCompanyId}`, async () => {
      for (const {vendor, rule} of selection) await this.assertRuleKeepsPricesPositive(vendor, rule);
      const rules = new Map(selection.map(({vendor, rule}) => [String(vendor._id), rule]));
      const open = (await Promise.all(catalogs.map((vendor) => this.dealerLinks(vendor, OPEN_LINK_STATUSES))))
        .flat()
        .filter((other) => isSameDealer(other, link) && !isRejectedInvite(other)); // reddedilen seçilirse yeniden davet gider
      // Perdeci bu arada vazgeçtiyse onaylanacak bir şey yoktur
      if (isApproval && !open.some((other) => other._id.equals(link._id) && other.status === "awaiting_approval")) throw inviteClosed();

      for (const item of open) {
        const rule = rules.get(item.vendorId);
        if (!rule) {
          await this.closeLink(item);
          continue;
        }
        const isRuleChanged = !isDeepStrictEqual(item.rule, rule);
        const isAwaiting = item.status === "awaiting_approval";
        const needsSync = isAwaiting || (item.status === "active" && isRuleChanged);
        if (isRuleChanged) await this.links.setRule(item._id, rule);
        if (isAwaiting && !(await this.links.changeStatus(item._id, "awaiting_approval", "active"))) throw inviteClosed();
        if (needsSync) await this.sync.requestLinkSync(item);
      }

      const uninvited = selection.filter(({vendor}) => !open.some((other) => other.vendorId === String(vendor._id)));
      if (uninvited.length > 0) await this.inviteDealer({phone: link.invitedPhone, label: link.dealerLabel, catalogs: uninvited});
      if (isApproval) await this.answerApplicationOf(link, "approved");
      await this.notifyInvitee(link);
    });
  }

  async rejectDealer(vendor: Vendor, linkId: string): Promise<void> {
    const link = await this.findOwnLink(vendor, linkId);
    if (!(await this.links.changeStatus(link._id, "awaiting_approval", "rejected"))) throw inviteClosed();
    for (const other of await this.otherCatalogLinks(link, "awaiting_approval")) {
      await this.links.changeStatus(other._id, "awaiting_approval", "rejected");
    }
    await this.answerApplicationOf(link, "rejected");
    await this.notifyInvitee(link);
  }

  /** Aynı perdecinin, aynı tedarikçinin öbür kataloglarıyla bağlantıları */
  private async otherCatalogLinks(link: StoredSupplierLink, status: "awaiting_approval" | "active"): Promise<StoredSupplierLink[]> {
    if (!link.dealerCompanyId) return [];
    return (await this.links.findByDealer(link.dealerCompanyId, [status])).filter(
      (other) => !other.own && other.supplierCompanyId === link.supplierCompanyId && other.vendorId !== link.vendorId
    );
  }

  async cancelInvite(vendor: Vendor, linkId: string): Promise<void> {
    const link = await this.findOwnLink(vendor, linkId);
    if (!(await this.links.changeStatus(link._id, "pending", "cancelled"))) throw inviteClosed();
    await this.notifyInvitee(link);
  }

  async endBySupplier(vendor: Vendor, linkId: string): Promise<void> {
    if (!(await this.sync.endLink(await this.findOwnLink(vendor, linkId)))) throw inviteClosed();
  }

  async retrySync(vendor: Vendor, linkId: string): Promise<void> {
    await this.sync.requestLinkSync(await this.findOwnLink(vendor, linkId));
  }

  /** Perdecinin açık uygulaması davet kartını bir sonraki heartbeat'te yenilesin */
  private async notifyInvitee(link: SupplierLink): Promise<void> {
    const companyId = link.dealerCompanyId ?? (await this.users.findByPhoneNumber(link.invitedPhone))?.companyId;
    if (companyId) await this.companies.bumpCatalogVersion(companyId);
  }

  // ========== PERDECİLERİN BAŞVURULARI ==========

  /** Başvurular tedarikçi firmanın kurucusunun numarasına gelir */
  private async applicationsTo(supplierCompanyId: string): Promise<StoredSupplierApplication[]> {
    const company = await this.companies.findById(supplierCompanyId);
    const founder = company?.creatorUserId ? await this.users.findById(company.creatorUserId) : null;
    if (!founder) return [];
    const pending = await this.applications.findPendingBySupplierPhone(founder.phoneNumber);
    return pending.filter((application) => application.dealerCompanyId !== supplierCompanyId);
  }

  private async findApplicationTo(catalogs: Vendor[], id: string): Promise<StoredSupplierApplication> {
    const pending = await this.applicationsTo(catalogs[0]!.ownerCompanyId!);
    const application = pending.find((item) => item._id.toHexString() === id);
    // Kapanmış, başkasına ait ve olmayan başvuru ayırt edilmez
    if (!application) throw applicationClosed();
    return application;
  }

  private async openLinksOfApplicant(catalogs: Vendor[], application: StoredSupplierApplication): Promise<StoredSupplierLink[]> {
    const open = (await Promise.all(catalogs.map((vendor) => this.dealerLinks(vendor, OPEN_LINK_STATUSES)))).flat();
    const {dealerCompanyId, dealerPhone} = application;
    // Kabul edilmiş davet kabul eden firmanındır; numara yalnızca yanıtlanmamış daveti eşler
    return open
      .filter((link) => (link.dealerCompanyId ? link.dealerCompanyId === dealerCompanyId : link.invitedPhone === dealerPhone))
      .sort((a, b) => Number(!!b.dealerCompanyId) - Number(!!a.dealerCompanyId));
  }

  async listApplications(catalogs: Vendor[]): Promise<DealerApplicationRow[]> {
    const pending = await this.applicationsTo(catalogs[0]!.ownerCompanyId!);
    if (pending.length === 0) return [];
    const companies = await this.companies.findByIds(pending.map((application) => application.dealerCompanyId));
    const names = new Map(companies.map((company) => [company._id.toHexString(), company.name]));
    return await Promise.all(
      pending
        .filter((application) => names.has(application.dealerCompanyId))
        .map(async (application) => ({
          _id: application._id.toHexString(),
          companyName: names.get(application.dealerCompanyId)!,
          phone: application.dealerPhone,
          links: (await this.openLinksOfApplicant(catalogs, application)).map((link) => ({
            catalogId: link.vendorId,
            status: link.status as DealerRow["status"],
            ...(isRejectedInvite(link) && {rejected: true as const}),
            rule: link.rule,
          })),
        }))
    );
  }

  /**
   * Başvuruyu onaylar: perdeci zaten istediği için seçilen kataloglar davet beklemeden bağlanır. Seçim kesindir,
   * seçilmeyen katalogdaki davet ya da bağlantı kapanır (bkz. `setDealerCatalogs`).
   */
  async approveApplication(catalogs: Vendor[], id: string, selection: CatalogRule[]): Promise<void> {
    const supplierCompanyId = catalogs[0]!.ownerCompanyId!;
    await runExclusive(`dealer-catalogs:${supplierCompanyId}`, () =>
      // Perdecinin iptali de bu sırayı bekler: iptal edilmiş başvuru bağlanmaz
      runExclusive(`supplier-application:${id}`, async () => {
        const application = await this.findApplicationTo(catalogs, id);
        const company = await this.companies.findById(application.dealerCompanyId);
        if (!company) throw applicationClosed();
        for (const {vendor, rule} of selection) await this.assertRuleKeepsPricesPositive(vendor, rule);

        const rules = new Map(selection.map(({vendor, rule}) => [String(vendor._id), rule]));
        const connected = new Set<string>();
        for (const link of await this.openLinksOfApplicant(catalogs, application)) {
          const rule = rules.get(link.vendorId);
          if (!rule || connected.has(link.vendorId)) await this.closeLink(link);
          else {
            await this.connectApplicant(link, application, rule);
            connected.add(link.vendorId);
          }
        }
        for (const {vendor, rule} of selection) {
          const vendorId = String(vendor._id);
          if (connected.has(vendorId)) continue;
          const link = await this.links.create({
            vendorId,
            supplierCompanyId,
            invitedPhone: application.dealerPhone,
            dealerLabel: company.name,
            status: "active",
            rule,
            ...applicantFields(vendorId, application),
            createdAt: Timestamp.now(),
          });
          await this.sync.requestLinkSync(link);
        }
        await this.applications.close(application._id, "approved");
        await this.companies.bumpCatalogVersion(application.dealerCompanyId);
      })
    );
  }

  /** Süren daveti ya da bekleyen kabulü bağlar; zaten bağlıysa yalnızca fark değişir */
  private async connectApplicant(link: StoredSupplierLink, application: StoredSupplierApplication, rule: PriceRule): Promise<void> {
    const isRuleChanged = !isDeepStrictEqual(link.rule, rule);
    if (isRuleChanged) await this.links.setRule(link._id, rule);
    if (link.status !== "active") {
      const fields = link.status === "pending" ? applicantFields(link.vendorId, application) : {};
      if (!(await this.links.changeStatus(link._id, link.status, "active", fields, ["dealerRejectedAt"]))) throw inviteClosed();
    }
    if (isRuleChanged || link.status !== "active") await this.sync.requestLinkSync(link);
  }

  /** Aynı perdecinin onay bekleyen kabulleri de reddedilir; bağlı katalogları etkilenmez */
  async rejectApplication(catalogs: Vendor[], id: string): Promise<void> {
    const application = await this.findApplicationTo(catalogs, id);
    if (!(await this.applications.close(application._id, "rejected"))) throw applicationClosed();
    for (const link of await this.openLinksOfApplicant(catalogs, application)) {
      if (link.status === "awaiting_approval") await this.links.changeStatus(link._id, "awaiting_approval", "rejected");
    }
    await this.companies.bumpCatalogVersion(application.dealerCompanyId);
  }

  /** Perdecinin kabul ettiği davet yanıtlandı: aynı tedarikçiye bekleyen başvurusu da yanıtlanmış sayılır */
  private async answerApplicationOf(link: StoredSupplierLink, status: "approved" | "rejected"): Promise<void> {
    for (const application of await this.applicationsTo(link.supplierCompanyId)) {
      if (application.dealerCompanyId === link.dealerCompanyId) await this.applications.close(application._id, status);
    }
  }

  private requireDealerAdmin(user: FIUser): string {
    if (!user.companyId) throw new AppError(400, "Create a company first", "COMPANY_REQUIRED");
    if (!isAdmin(user.role)) throw new AppError(403, "Only company admins can do this", "ADMIN_ONLY");
    return user.companyId;
  }

  /** Yanıt, numara tedarikçinin olsa da olmasa da aynıdır: kimin tedarikçi olduğu numara denenerek öğrenilemez */
  async applyToSupplier(user: FIUser, input: {phone: string; sameName?: "merge" | "separate"}): Promise<MyApplicationRow> {
    const companyId = this.requireDealerAdmin(user);
    const supplierPhone = normalizePhoneNumber(input.phone);
    if (!supplierPhone) throw new AppError(400, "Invalid phone number", "INVALID_PHONE_NUMBER");
    const [company, owner] = await Promise.all([this.companies.findById(companyId), this.users.findByPhoneNumber(supplierPhone)]);
    if (company?.isDemo) throw new AppError(400, "Demo company cannot be connected", "DEMO_COMPANY");
    if (owner?.companyId === companyId) throw new AppError(400, "Cannot apply to your own company", "OWN_COMPANY");

    try {
      const application = await this.applications.create({
        supplierPhone,
        dealerCompanyId: companyId,
        dealerPhone: user.phoneNumber,
        ...(input.sameName === "merge" && {merge: true}),
        status: "pending",
        openKey: applicationKey(companyId, supplierPhone),
        createdAt: Timestamp.now(),
      });
      if (owner?.companyId) await this.companies.bumpCatalogVersion(owner.companyId);
      return toMyApplication(application);
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new AppError(400, "Already applied to this number", "ALREADY_APPLIED");
      throw error;
    }
  }

  /** Numara başına son başvuru; iptal edilenler ve eskiden yanıtlananlar yazılmaz */
  async listMyApplications(user: FIUser): Promise<MyApplicationRow[]> {
    const all = await this.applications.findByDealer(this.requireDealerAdmin(user));
    const seen = new Set<string>();
    return all
      .filter(({supplierPhone}) => !seen.has(supplierPhone) && seen.add(supplierPhone))
      .filter(
        ({status, updatedAt}) =>
          status === "pending" || (status !== "cancelled" && Date.now() - timestampSchema.parse(updatedAt).toMillis() < ANSWERED_APPLICATION_MS)
      )
      .map(toMyApplication);
  }

  async cancelApplication(user: FIUser, id: string): Promise<void> {
    const companyId = this.requireDealerAdmin(user);
    await runExclusive(`supplier-application:${id}`, async () => {
      const application = await this.applications.findById(id);
      if (!application || application.dealerCompanyId !== companyId) throw notFound();
      if (!(await this.applications.close(application._id, "cancelled"))) throw applicationClosed();
      const owner = await this.users.findByPhoneNumber(application.supplierPhone);
      if (owner?.companyId) await this.companies.bumpCatalogVersion(owner.companyId);
    });
  }

  // ========== PERDECİNİN TARAFI ==========

  /** Kullanıcıya görünen davetler: kendi numarasına gelenler; yöneticiyse ekibinin numaralarına gelenler de */
  async listInvites(user: FIUser): Promise<SupplierInvite[]> {
    const pending = await this.links.findPendingByPhones(await this.phonesOf(user));
    const connected = user.companyId ? await this.links.findByDealer(user.companyId, ["awaiting_approval", "active"]) : [];
    const connectedVendorIds = new Set(connected.map((link) => link.vendorId));
    const visible = [
      ...connected.filter((link) => link.status === "awaiting_approval"),
      ...pending.filter((link) => !connectedVendorIds.has(link.vendorId) && link.supplierCompanyId !== user.companyId),
    ];
    if (visible.length === 0) return [];

    const [masters, ownVendors] = await Promise.all([
      this.vendors.findByIds([...new Set(visible.map((link) => link.vendorId))]),
      user.companyId ? this.vendors.findAll(user.companyId) : [],
    ]);
    const names = new Map(masters.map((master) => [String(master._id), master.name]));

    const seen = new Set<string>();
    return visible
      .filter((link) => names.has(link.vendorId) && !seen.has(link.vendorId) && seen.add(link.vendorId))
      .map((link) => ({
        _id: link._id.toHexString(),
        supplierName: names.get(link.vendorId)!,
        status: link.status as SupplierInvite["status"],
        hasSameNameVendor: needsMergeChoice(ownVendors, link.vendorId, names.get(link.vendorId)!),
      }));
  }

  private async phonesOf(user: FIUser): Promise<string[]> {
    const team = user.companyId && isAdmin(user.role) ? await this.users.findByCompanyId(user.companyId) : [];
    return [...new Set([user.phoneNumber, ...team.map((member) => member.phoneNumber)])];
  }

  private async findInvite(user: FIUser, linkId: string): Promise<{link: StoredSupplierLink; companyId: string}> {
    const link = await this.links.findById(linkId);
    if (!link || link.own) throw inviteClosed();
    const isMine = link.dealerCompanyId ? link.dealerCompanyId === user.companyId : (await this.phonesOf(user)).includes(link.invitedPhone);
    if (!isMine) throw new AppError(403, "Invite does not belong to you", "INVITE_NOT_FOR_YOU");
    if (!user.companyId) throw new AppError(400, "Create a company first", "COMPANY_REQUIRED");
    if (!isAdmin(user.role)) throw new AppError(403, "Only company admins can respond", "ADMIN_ONLY");
    return {link, companyId: user.companyId};
  }

  /** Perdeci tedarikçinin başka kataloğuna zaten bağlıysa yeniden onay istenmez, hemen bağlanır (`connected`) */
  async acceptInvite(user: FIUser, linkId: string, sameName?: "merge" | "separate"): Promise<{connected: boolean}> {
    const {link, companyId} = await this.findInvite(user, linkId);
    if (link.status !== "pending" || link.dealerRejectedAt) throw inviteClosed();
    if (link.supplierCompanyId === companyId) throw new AppError(400, "Cannot connect to your own catalog", "OWN_COMPANY");
    const [company, master] = await Promise.all([this.companies.findById(companyId), this.vendors.findById(link.vendorId)]);
    if (company?.isDemo) throw new AppError(400, "Demo company cannot be connected", "DEMO_COMPANY");
    if (!master) throw inviteClosed();
    if (!sameName && needsMergeChoice(await this.vendors.findAll(companyId), link.vendorId, master.name)) {
      throw new AppError(409, "A vendor with the same name exists", "SAME_NAME_VENDOR");
    }

    try {
      const accepted = await this.links.changeStatus(link._id, "pending", "awaiting_approval", {
        dealerCompanyId: companyId,
        openDealerKey: dealerKey(link.vendorId, companyId),
        ...(sameName === "merge" && {merge: true}),
      });
      if (!accepted) throw inviteClosed();
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new AppError(400, "Already connected to this supplier", "ALREADY_CONNECTED");
      throw error;
    }
    const isApproved = (await this.otherCatalogLinks({...link, dealerCompanyId: companyId}, "active")).length > 0;
    const connected = isApproved && (await this.links.changeStatus(link._id, "awaiting_approval", "active"));
    if (connected) await this.sync.requestLinkSync(link);
    await this.companies.bumpCatalogVersion(link.supplierCompanyId);
    return {connected};
  }

  async rejectInvite(user: FIUser, linkId: string): Promise<void> {
    const {link} = await this.findInvite(user, linkId);
    if (!(await this.links.markRejectedByDealer(link._id))) throw inviteClosed();
    await this.companies.bumpCatalogVersion(link.supplierCompanyId);
  }

  /** Onay beklerken vazgeçme: davet yeniden yanıtlanabilir olur */
  async withdrawAcceptance(user: FIUser, linkId: string): Promise<void> {
    const {link} = await this.findInvite(user, linkId);
    if (!(await this.links.changeStatus(link._id, "awaiting_approval", "pending", {}, ["dealerCompanyId", "openDealerKey", "merge"]))) {
      throw inviteClosed();
    }
    await this.companies.bumpCatalogVersion(link.supplierCompanyId);
  }

  /** Perdeci bağlantıyı bitirir (tedarikçi detayı) ya da bağlı tedarikçiyi silmeden önce çağrılır */
  async endByDealer(user: FIUser, vendorId: string): Promise<void> {
    const companyId = user.companyId!;
    const vendor = await this.vendors.findById(vendorId, companyId);
    if (!vendor) throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    if (vendor.supplierLink === "own") throw new AppError(403, "Your own catalog cannot be disconnected", "SUPPLIER_MANAGED");
    if (vendor.supplierLink !== "active") throw new AppError(400, "Vendor is not connected", "NOT_CONNECTED");
    if (!isAdmin(user.role)) throw new AppError(403, "Only company admins can do this", "ADMIN_ONLY");

    const link = (await this.links.findByDealer(companyId, ["active"])).find((item) => item.vendorId === vendor.sourceVendorId);
    if (link) {
      await this.sync.endLink(link);
      await this.companies.bumpCatalogVersion(link.supplierCompanyId);
    } else {
      await this.vendors.setFields(vendorId, {supplierLink: "ended"}, [], companyId);
    }
  }

  /** Tedarikçi silinmeden önce: bağlıysa bağlantı biter ki sonraki aktarım geri getirmesin */
  async beforeVendorDelete(user: FIUser, vendorId: string): Promise<void> {
    const vendor = await this.vendors.findById(vendorId, user.companyId!);
    if (vendor?.supplierLink === "active" || vendor?.supplierLink === "own") await this.endByDealer(user, vendorId);
  }
}

/** Aynı adlı kayıt varsa sorulur; daha önce bağlanmış kopya varsa o yeniden bağlanır, sorulmaz */
const needsMergeChoice = (vendors: Vendor[], masterId: string, name: string): boolean =>
  !vendors.some((vendor) => vendor.sourceVendorId === masterId) && !!findMergeCandidate(vendors, name);

/** Başvuran firmayı bağlantıya yazan alanlar */
const applicantFields = (vendorId: string, {dealerCompanyId, merge}: SupplierApplication): Partial<SupplierLink> => ({
  dealerCompanyId,
  openDealerKey: dealerKey(vendorId, dealerCompanyId),
  ...(merge && {merge: true}),
});

const toMyApplication = ({_id, supplierPhone, status, createdAt}: StoredSupplierApplication): MyApplicationRow => ({
  _id: _id.toHexString(),
  phone: supplierPhone,
  status: status as MyApplicationRow["status"],
  createdAt,
});

const toCatalogProduct = ({_id, name, code, price, currency, description, categoryId}: Product) => ({
  _id: String(_id),
  name,
  code,
  price,
  currency,
  description,
  categoryId,
});

/** Perdeciye açılacak katalog ve fiyat farkı */
type CatalogRule = {vendor: Vendor; rule: PriceRule};

const isRejectedInvite = (link: SupplierLink): boolean => link.status === "pending" && !!link.dealerRejectedAt;

/** Aynı numara ya da kabul etmiş aynı firma */
const isSameDealer = (a: SupplierLink, b: SupplierLink): boolean =>
  a.invitedPhone === b.invitedPhone || (!!a.dealerCompanyId && a.dealerCompanyId === b.dealerCompanyId);

function groupByDealer(links: StoredSupplierLink[]): StoredSupplierLink[][] {
  let groups: StoredSupplierLink[][] = [];
  for (const link of links) {
    const matching = groups.filter((group) => group.some((other) => isSameDealer(other, link)));
    groups = [...groups.filter((group) => !matching.includes(group)), [...matching.flat(), link]];
  }
  return groups;
}

const toDealerRow = (link: StoredSupplierLink, catalogName: string, dealerId: string, companyName?: string): DealerRow => ({
  _id: link._id.toHexString(),
  label: link.dealerLabel,
  phone: link.invitedPhone,
  ...(companyName && {companyName}),
  status: link.status as DealerRow["status"],
  ...(isRejectedInvite(link) && {rejected: true as const}),
  rule: link.rule,
  syncFailed: link.status === "active" && link.syncStatus === "failed",
  catalogId: link.vendorId,
  catalogName,
  dealerId,
});

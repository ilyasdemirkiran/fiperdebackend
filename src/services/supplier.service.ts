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
import {UserRepository} from "@/repositories/user.repository";
import {VendorDocumentRepository} from "@/repositories/vendor-document.repository";
import {VendorRepository} from "@/repositories/vendor.repository";
import {applyPriceRule, productsBelowZero} from "@/services/supplier-price";
import {type PhotoSize, ProductPhotoService} from "@/services/product-photo.service";
import {findMergeCandidate, SupplierSyncService} from "@/services/supplier-sync.service";
import type {Company} from "@/types/company/company";
import {normalizePhoneNumber} from "@/types/phone_number";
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

/** Tedarikçinin gördüğü perdeci satırı. Perdecinin kimliği, reddi ve başka hiçbir verisi yazılmaz. */
export interface DealerRow {
  _id: string;
  label: string;
  phone: string;
  /** Perdeci kabul ettikten sonra kayıtlı firma adı */
  companyName?: string;
  status: "pending" | "awaiting_approval" | "active" | "ended";
  rule: PriceRule;
  syncFailed: boolean;
}

/** Perdecinin gördüğü davet. Fark yazılmaz. */
export interface SupplierInvite {
  _id: string;
  supplierName: string;
  status: "pending" | "awaiting_approval";
  /** Firmada aynı adlı kayıt var: kabul ederken "birleştir / ayrı ekle" seçilmeli */
  hasSameNameVendor: boolean;
}

const VISIBLE_STATUSES: SupplierLink["status"][] = [...OPEN_LINK_STATUSES, "ended"];

/** Liste fiyatının üst sınırı */
export const MAX_LIST_PRICE = 1_000_000_000;
const toCents = (price: number) => Math.round(price * 100);

const notFound = () => new AppError(404, "Not found", "SUPPLIER_RECORD_NOT_FOUND");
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
    private readonly photos: ProductPhotoService = new ProductPhotoService()
  ) {}

  // ========== TEDARİKÇİLİK (yönetim paneli) ==========

  /**
   * `catalogOnly` gönderilmezse görünüm değişmez; tedarikçilik kapanınca kalkar.
   * `catalogName` perdecilerin gördüğü addır; gönderilmezse yeni katalog firma adını alır, var olanın adı değişmez.
   */
  async setSupplier(companyId: string, isSupplier: boolean, catalogOnly?: boolean, catalogName?: string): Promise<Company> {
    const company = await this.companies.findById(companyId);
    if (!company) throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    if (isSupplier && company.isDemo) throw new AppError(400, "Demo company cannot be a supplier", "DEMO_COMPANY");

    if (isSupplier) await this.openCatalog(companyId, company.name, catalogName);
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

  /** Katalog bir kez açılır; tedarikçinin kendi firması da liste fiyatlı bir kopya alır (kendi teklifleri için) */
  private async openCatalog(companyId: string, companyName: string, catalogName?: string): Promise<void> {
    const existing = await this.vendors.findByOwnerCompanyId(companyId);
    const name = catalogName ?? existing?.name ?? companyName;
    const vendor =
      existing ??
      (await this.vendors.create({name, ownerCompanyId: companyId, copiedToCompanyIds: [], createdAt: Timestamp.now()}));
    const vendorId = vendor._id!.toString();
    if (vendor.name !== name) {
      await this.vendors.setFields(vendorId, {name}, []);
      await this.sync.requestVendorSync(vendorId);
    }
    try {
      const own = await this.links.create({
        vendorId,
        supplierCompanyId: companyId,
        dealerCompanyId: companyId,
        invitedPhone: "",
        dealerLabel: name,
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
    const vendor = await this.vendors.findByOwnerCompanyId(supplierCompanyId);
    if (!vendor) return;
    for (const link of await this.links.findByVendorId(vendor._id!.toString(), OPEN_LINK_STATUSES)) {
      await this.closeLink(link);
    }
  }

  /** Açık bağlantıyı durumuna göre kapatır: bağlıysa biter, davetse iptal olur */
  private async closeLink(link: StoredSupplierLink): Promise<void> {
    if (link.status === "active") {
      await this.sync.endLink(link);
      return;
    }
    if (await this.links.changeStatus(link._id, link.status, "cancelled")) await this.notifyInvitee(link);
  }

  /** Bağlı perdeci sayısı (kendi kopyası hariç) */
  async countActiveDealers(supplierCompanyId: string): Promise<number> {
    const vendor = await this.vendors.findByOwnerCompanyId(supplierCompanyId);
    if (!vendor) return 0;
    return (await this.dealerLinks(vendor, ["active"])).length;
  }

  /** Firma silinmeden önce: perdeciyse bağlantıları biter; tedarikçiyse kataloğu da silinir */
  async handleCompanyDeletion(companyId: string): Promise<void> {
    for (const link of await this.links.findByDealer(companyId, ["awaiting_approval", "active"])) {
      if (link.status === "active") await this.sync.endLink(link);
      else await this.links.changeStatus(link._id, "awaiting_approval", "ended");
      await this.companies.bumpCatalogVersion(link.supplierCompanyId);
    }
    const vendor = await this.vendors.findByOwnerCompanyId(companyId);
    if (!vendor) return;
    await this.closeAllLinks(companyId);
    const vendorId = vendor._id!.toString();
    await this.vendors.delete(vendorId);
    await this.products.deleteByVendorId(vendorId);
    await this.documents.deleteByVendorId(vendorId);
  }

  // ========== KATALOĞUM ==========

  /** Tedarikçi uçlarının kapısı: tedarikçi firmanın yöneticisi değilse 403 */
  async requireCatalog(user: FIUser): Promise<Vendor> {
    const company = user.companyId && isAdmin(user.role) ? await this.companies.findById(user.companyId) : null;
    if (!company?.isSupplier) throw new AppError(403, "Only supplier admins can do this", "SUPPLIER_ONLY");
    const vendor = await this.vendors.findByOwnerCompanyId(user.companyId!);
    if (!vendor) throw notFound();
    return vendor;
  }

  async getCatalog(vendor: Vendor) {
    const vendorId = vendor._id!.toString();
    const [products, dealers] = await Promise.all([this.products.findByVendorId(vendorId), this.dealerLinks(vendor, ["active"])]);
    const photos = await this.photos.listByProduct(undefined, products.map((product) => String(product._id)));
    const {_id, name, phone, city, district, address, description} = vendor;
    return {
      info: {_id: String(_id), name, phone, city, district, address, description},
      products: products.map((product) => {
        const photoIds = photos.get(String(product._id));
        return {...toCatalogProduct(product), ...(photoIds && {photos: photoIds})};
      }),
      activeDealerCount: dealers.length,
    };
  }

  async updateInfo(vendor: Vendor, info: CatalogInfo): Promise<void> {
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
    return {product: {...toCatalogProduct(product), qrId: productId, photos}, activeDealerCount: dealers.length};
  }

  /** Karekoddaki ürün kullanıcının yönettiği katalogdaysa kimliği */
  async findCatalogProductId(user: FIUser, qrId: string): Promise<string | undefined> {
    if (!ObjectId.isValid(qrId) || !isAdmin(user.role)) return undefined;
    const [company, product] = await Promise.all([this.companies.findById(user.companyId!), this.products.findById(qrId)]);
    if (!company?.isSupplier || !product?.vendorId) return undefined;
    const vendor = await this.vendors.findByOwnerCompanyId(user.companyId!);
    return vendor && String(vendor._id) === String(product.vendorId) ? qrId : undefined;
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
    const dealers = links.filter((link) => productsBelowZero(products, link.rule).length > 0).map((link) => link.dealerLabel);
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

  async listDealers(vendor: Vendor): Promise<DealerRow[]> {
    const all = await this.dealerLinks(vendor, VISIBLE_STATUSES);
    // Yeniden davet edilen perdecinin biten eski satırı gösterilmez
    const links = all.filter(
      (link, index) =>
        link.status !== "ended" ||
        !all.some(
          (other, otherIndex) =>
            other !== link &&
            (other.status !== "ended" || otherIndex > index) &&
            (other.invitedPhone === link.invitedPhone || (!!link.dealerCompanyId && other.dealerCompanyId === link.dealerCompanyId))
        )
    );
    const companyIds = [...new Set(links.map((link) => link.dealerCompanyId).filter((id): id is string => !!id))];
    const companies = companyIds.length > 0 ? await this.companies.findByIds(companyIds) : [];
    const names = new Map(companies.map((company) => [company._id.toHexString(), company.name]));
    return links.map((link) => toDealerRow(link, link.dealerCompanyId ? names.get(link.dealerCompanyId) : undefined));
  }

  /** Yanıt, numara kayıtlı olsa da olmasa da aynıdır: Fi-Perde kullandığı tedarikçiye belli edilmez */
  async inviteDealer(vendor: Vendor, input: {phone: string; label: string; rule: PriceRule}): Promise<DealerRow> {
    const phone = normalizePhoneNumber(input.phone);
    if (!phone) throw new AppError(400, "Invalid phone number", "INVALID_PHONE_NUMBER");
    const user = await this.users.findByPhoneNumber(phone);
    if (user?.companyId && user.companyId === vendor.ownerCompanyId) {
      throw new AppError(400, "Cannot invite your own company", "OWN_COMPANY");
    }
    await this.assertRuleKeepsPricesPositive(vendor, input.rule);

    const vendorId = vendor._id!.toString();
    try {
      const link = await this.links.create({
        vendorId,
        supplierCompanyId: vendor.ownerCompanyId!,
        invitedPhone: phone,
        dealerLabel: input.label,
        status: "pending",
        rule: input.rule,
        openPhoneKey: phoneKey(vendorId, phone),
        createdAt: Timestamp.now(),
      });
      if (user?.companyId) await this.companies.bumpCatalogVersion(user.companyId);
      return toDealerRow(link);
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new AppError(400, "This number is already invited", "ALREADY_INVITED");
      throw error;
    }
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

  async approveDealer(vendor: Vendor, linkId: string): Promise<void> {
    const link = await this.findOwnLink(vendor, linkId);
    if (!(await this.links.changeStatus(link._id, "awaiting_approval", "active"))) throw inviteClosed();
    await this.sync.requestLinkSync(link);
  }

  async rejectDealer(vendor: Vendor, linkId: string): Promise<void> {
    const link = await this.findOwnLink(vendor, linkId);
    if (!(await this.links.changeStatus(link._id, "awaiting_approval", "rejected"))) throw inviteClosed();
    await this.notifyInvitee(link);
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

  async acceptInvite(user: FIUser, linkId: string, sameName?: "merge" | "separate"): Promise<void> {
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
    await this.companies.bumpCatalogVersion(link.supplierCompanyId);
  }

  async rejectInvite(user: FIUser, linkId: string): Promise<void> {
    const {link} = await this.findInvite(user, linkId);
    if (!(await this.links.markRejectedByDealer(link._id))) throw inviteClosed();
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

const toCatalogProduct = ({_id, name, code, price, currency, description, categoryId}: Product) => ({
  _id: String(_id),
  name,
  code,
  price,
  currency,
  description,
  categoryId,
});

const toDealerRow = (link: StoredSupplierLink, companyName?: string): DealerRow => ({
  _id: link._id.toHexString(),
  label: link.dealerLabel,
  phone: link.invitedPhone,
  ...(companyName && {companyName}),
  status: link.status as DealerRow["status"],
  rule: link.rule,
  syncFailed: link.status === "active" && link.syncStatus === "failed",
});

import {Timestamp} from "firebase-admin/firestore";
import {CompanyRepository} from "@/repositories/company.repository";
import {ProductRepository} from "@/repositories/product.repository";
import {type StoredSupplierLink, SupplierLinkRepository} from "@/repositories/supplier-link.repository";
import {VendorRepository} from "@/repositories/vendor.repository";
import {applyPriceRule, productsBelowZero} from "@/services/supplier-price";
import {diffFields, planProductSync, sameVendorName, SYNCED_VENDOR_FIELDS} from "@/services/vendor-sync";
import type {Vendor} from "@/types/vendor/vendor";
import {logger} from "@/utils/logger";

const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

/** Aynı bağlantının aktarımı ve bitirilmesi sıraya girer: biten bağlantıya süren aktarım yeniden "bağlı" yazmasın */
const queues = new Map<string, Promise<unknown>>();

function runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
  const settled = next.catch(() => {}).finally(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  queues.set(key, settled);
  return next;
}

/** Tenant'ta tedarikçi adı tekildir: ad başka kayıttaysa "Örnek Kumaş (bağlı)", o da doluysa "(bağlı 2)"… */
export function freeVendorName(name: string, takenNames: string[]): string {
  const isTaken = (candidate: string) => takenNames.some((taken) => sameVendorName(taken, candidate));
  let candidate = name;
  for (let i = 1; isTaken(candidate); i++) {
    candidate = `${name} (bağlı${i === 1 ? "" : ` ${i}`})`;
  }
  return candidate;
}

/**
 * Tedarikçinin kataloğunu bağlı perdecilerin veritabanına, her birinin fiyat farkı uygulanmış olarak yazar.
 * Kaydı bekletmez: değişiklik `syncStatus: "pending"` ile işaretlenir, aktarım arka planda çalışır, hata olursa
 * yeniden denenir. Liste fiyatı ve fark perdecinin veritabanına hiç yazılmaz. Belge aktarılmaz.
 */
export class SupplierSyncService {
  constructor(
    private readonly links: SupplierLinkRepository = new SupplierLinkRepository(),
    private readonly vendors: VendorRepository = new VendorRepository(),
    private readonly products: ProductRepository = new ProductRepository(),
    private readonly companies: CompanyRepository = new CompanyRepository(),
    private readonly retryDelays: number[] = RETRY_DELAYS_MS
  ) {}

  /** Katalog değişti: bağlı bütün perdecilere arka planda aktar */
  async requestVendorSync(vendorId: string): Promise<void> {
    this.start(await this.links.requestSync({vendorId}));
  }

  /** Tek bağlantı: onay, fark değişikliği, "Tekrar dene" */
  async requestLinkSync(link: StoredSupplierLink): Promise<void> {
    this.start(await this.links.requestSync({_id: link._id}));
  }

  /** Sunucu aktarım sürerken kapanmışsa kaldığı yerden */
  async resumePending(): Promise<void> {
    const pending = await this.links.findUnsynced();
    if (pending.length > 0) logger.info("Resuming supplier syncs", {count: pending.length});
    this.start(pending);
  }

  private start(links: StoredSupplierLink[]): void {
    for (const link of links) {
      this.syncWithRetry(link._id.toHexString()).catch((error) =>
        logger.error("Supplier sync crashed", error, {linkId: link._id.toHexString()})
      );
    }
  }

  async syncWithRetry(linkId: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const isLast = attempt >= this.retryDelays.length;
      if (await runExclusive(linkId, () => this.syncOnce(linkId, isLast))) return;
      await new Promise((resolve) => setTimeout(resolve, this.retryDelays[attempt]));
    }
  }

  /** Bittiyse (ya da yapılacak iş kalmadıysa) `true`, yeniden denenecekse `false` */
  private async syncOnce(linkId: string, isLast: boolean): Promise<boolean> {
    for (;;) {
      const link = await this.links.findById(linkId);
      if (link?.status !== "active" || link.syncStatus !== "pending") return true;
      const syncRev = link.syncRev ?? 0;
      try {
        await this.writeCopy(link);
        if (await this.links.finishSync(link._id, syncRev, "ok")) return true;
      } catch (error) {
        logger.error("Failed to sync supplier catalog to dealer", error, {linkId, isLast});
        if (!isLast) return false;
        if (await this.links.finishSync(link._id, syncRev, "failed")) return true;
      }
      // Bu arada katalog yeniden değişti: baştan oku
    }
  }

  private async writeCopy(link: StoredSupplierLink): Promise<void> {
    const companyId = link.dealerCompanyId!;
    const [company, master] = await Promise.all([this.companies.findById(companyId), this.vendors.findById(link.vendorId)]);
    if (!company || !master) throw new Error("Dealer company or supplier catalog is missing");

    const listed = await this.products.findByVendorId(link.vendorId);
    if (productsBelowZero(listed, link.rule).length > 0) throw new Error("Price rule produces a non-positive price");
    const priced = listed.map((product) => ({...product, price: applyPriceRule(product.price, product.currency, link.rule)}));

    const copy = await this.writeVendor(link, master, companyId);
    const copyId = copy._id!.toString();
    const copies = await this.products.findByVendorId(copyId, companyId);
    const plan = planProductSync(priced, copies, copy.name, {adoptUnlinked: !!link.merge, syncCategory: true});

    const now = Timestamp.now();
    await this.products.bulkCreate(
      plan.toCreate.map((product) => ({
        name: product.name,
        ...(product.code && {code: product.code}),
        price: product.price,
        currency: product.currency,
        ...(product.description && {description: product.description}),
        ...(product.categoryId && {categoryId: product.categoryId}),
        vendorName: copy.name,
        sourceProductId: product._id!.toString(),
        createdAt: now,
      })),
      copyId,
      companyId
    );
    await this.products.bulkSetFields(plan.toUpdate.map((update) => ({...update, set: {...update.set, updatedAt: now}})), companyId);
    if (plan.toDelete.length > 0) await this.products.bulkDelete(plan.toDelete, copyId, companyId);

    await this.companies.bumpCatalogVersion(companyId);
  }

  /** Perdecideki tedarikçi kaydı: önce eski bağlı kopya, sonra (Birleştir) aynı adlı kayıt, yoksa yenisi */
  private async writeVendor(link: StoredSupplierLink, master: Vendor, companyId: string): Promise<Vendor> {
    const all = await this.vendors.findAll(companyId);
    let copy = all.find((vendor) => vendor.sourceVendorId === link.vendorId);
    if (!copy && link.merge) {
      copy = findMergeCandidate(all, master.name);
      // Panelden kopyalanmış kayıt başka kaynağa bağlıdır; bağ durursa ürünleri "silinmiş" sayılıp kaldırılırdı
      if (copy?.sourceVendorId) await this.products.clearSource(copy._id!.toString(), companyId);
    }

    const name = freeVendorName(master.name, all.filter((vendor) => vendor !== copy).map((vendor) => vendor.name));
    const fields = {...master, name};
    const supplierLink = link.own ? "own" : "active";

    if (!copy) {
      const {phone, city, district, address, description} = fields;
      return await this.vendors.create(
        {name, phone, city, district, address, description, sourceVendorId: link.vendorId, supplierLink, createdAt: Timestamp.now()},
        companyId
      );
    }
    const patch = diffFields<Vendor>(fields, copy, SYNCED_VENDOR_FIELDS);
    const updated = await this.vendors.setFields(
      copy._id!.toString(),
      {...patch.set, sourceVendorId: link.vendorId, supplierLink},
      patch.unset,
      companyId
    );
    if (!updated) throw new Error("Vendor copy disappeared during sync");
    return updated;
  }

  /**
   * Bağlantıyı bitirir: tedarikçi ve ürünleri son fiyatlarıyla perdecide kalır, kilitler açılır.
   * Bağlantı zaten kapalıysa `false`.
   */
  async endLink(link: StoredSupplierLink): Promise<boolean> {
    return await runExclusive(link._id.toHexString(), async () => {
      if (!(await this.links.changeStatus(link._id, "active", "ended"))) return false;
      const companyId = link.dealerCompanyId!;
      if (await this.companies.findById(companyId)) {
        const copy = await this.vendors.findBySourceVendorId(link.vendorId, companyId);
        if (copy) await this.vendors.setFields(copy._id!.toString(), {supplierLink: "ended"}, [], companyId);
        await this.companies.bumpCatalogVersion(companyId);
      }
      return true;
    });
  }
}

/** Birleştirilebilecek aynı adlı kayıt: başka bir tedarikçi firmaya bağlı olan sayılmaz */
export const findMergeCandidate = (vendors: Vendor[], name: string): Vendor | undefined =>
  vendors.find((vendor) => sameVendorName(vendor.name, name) && vendor.supplierLink !== "active" && vendor.supplierLink !== "own");

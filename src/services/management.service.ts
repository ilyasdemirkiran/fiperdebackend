import { ManagementRepository } from "@/repositories/management.repository";
import { CompanyRepository } from "@/repositories/company.repository";
import { VendorRepository } from "@/repositories/vendor.repository";
import { ProductRepository } from "@/repositories/product.repository";
import { VendorDocumentRepository } from "@/repositories/vendor-document.repository";
import { CompanyNoteRepository } from "@/repositories/company-note.repository";
import { SubscriptionRepository } from "@/repositories/subscription.repository";
import {
  createCompanyNoteSchema,
  updateCompanyNoteSchema,
  type CompanyNoteDb,
} from "@/types/company/company_note";
import type { CompanyActivityCounts, CompanyWithUsers, VendorWithProducts, CompanyDetail, ManagementUser, VendorSyncResult } from "@/types/management/management";
import type { Company } from "@/types/company/company";
import type { Vendor } from "@/types/vendor/vendor";
import type { Product } from "@/types/vendor/product/product";
import { ALLOWED_DOCUMENT_MIME_TYPES, type VendorDocumentMetadata } from "@/types/vendor/vendor_document";
import { isEmptyPatch, planDocumentSync, planProductSync, sameVendorName, vendorPatch } from "@/services/vendor-sync";
import { AppError } from "@/middleware/error-handler";
import { logger } from "@/utils/logger";
import { Timestamp } from "firebase-admin/firestore";
import { Binary, ObjectId } from "mongodb";
import { format } from "date-fns";
import { SupplierService } from "@/services/supplier.service";
import { SupplierSyncService } from "@/services/supplier-sync.service";
import { computeQuoteSummary } from "@/services/quote-summary";

export class ManagementService {
  private repository: ManagementRepository;
  private companyRepo: CompanyRepository;
  private vendorRepo: VendorRepository;
  private productRepo: ProductRepository;
  private documentRepo: VendorDocumentRepository;
  private companyNoteRepo: CompanyNoteRepository;
  private subscriptionRepo: SubscriptionRepository;
  private supplierService: SupplierService;
  private supplierSync: SupplierSyncService;

  constructor(
    repository?: ManagementRepository,
    companyRepo?: CompanyRepository,
    vendorRepo?: VendorRepository,
    productRepo?: ProductRepository,
    documentRepo?: VendorDocumentRepository,
    companyNoteRepo?: CompanyNoteRepository,
    subscriptionRepo?: SubscriptionRepository,
    supplierService?: SupplierService,
    supplierSync?: SupplierSyncService
  ) {
    this.repository = repository ?? new ManagementRepository();
    this.companyRepo = companyRepo ?? new CompanyRepository();
    this.vendorRepo = vendorRepo ?? new VendorRepository();
    this.productRepo = productRepo ?? new ProductRepository();
    this.documentRepo = documentRepo ?? new VendorDocumentRepository();
    this.companyNoteRepo = companyNoteRepo ?? new CompanyNoteRepository();
    this.subscriptionRepo = subscriptionRepo ?? new SubscriptionRepository();
    this.supplierService = supplierService ?? new SupplierService();
    this.supplierSync = supplierSync ?? new SupplierSyncService();
  }

  // =====================
  // COMPANY MANAGEMENT
  // =====================

  async setCompanyDemoStatus(companyId: string, isDemo: boolean): Promise<Company> {
    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }

    const updated = await this.companyRepo.setDemoCompany(companyId, isDemo);
    if (!updated) {
      throw new AppError(500, "Failed to update demo company status", "UPDATE_FAILED");
    }

    logger.info("Company demo status updated", { companyId, isDemo });
    return updated;
  }

  /** Firmayı tedarikçi yapar ya da tedarikçiliği kapatır (bütün bağlantılar biter) */
  async setCompanySupplierStatus(companyId: string, isSupplier: boolean, catalogOnly?: boolean, catalogName?: string): Promise<Company> {
    return await this.supplierService.setSupplier(companyId, isSupplier, catalogOnly, catalogName);
  }

  async listCompaniesWithUsers(): Promise<CompanyWithUsers[]> {
    const [companies, notesCounts] = await Promise.all([
      this.repository.findAllCompanies(),
      this.companyNoteRepo.countByCompany(),
    ]);

    const companiesWithUsers: CompanyWithUsers[] = await Promise.all(
      companies.map(async (company) => {
        const [users, subscription] = await Promise.all([
          this.repository.findUsersByIds(company.userIds),
          this.subscriptionRepo.findByCompanyId(company._id!.toString())
        ]);
        return { ...company, users, subscription, notesCount: notesCounts.get(company._id!.toString()) ?? 0 };
      })
    );

    return companiesWithUsers;
  }

  /** Firması olmayanlar dahil tüm kullanıcılar; şifre kodu üretmek için telefon ve şifre durumuyla. */
  async listUsers(): Promise<ManagementUser[]> {
    const [users, companies, withPassword] = await Promise.all([
      this.repository.findAllUsers(),
      this.repository.findAllCompanies(),
      this.repository.findUserIdsWithPassword(),
    ]);
    const companyNames = new Map(companies.map((c) => [c._id!.toString(), c.name]));

    return users.map((user) => ({
      _id: user._id,
      name: user.name,
      surname: user.surname,
      phoneNumber: user.phoneNumber,
      role: user.role,
      companyId: user.companyId,
      createdAt: user.createdAt,
      companyName: (user.companyId && companyNames.get(user.companyId)) || null,
      hasPassword: withPassword.has(String(user._id)),
    }));
  }

  /**
   * Tüm firmaların seçili gündeki değişiklik sayıları (firma listesi tablosu için tek istek).
   * Firma başına birkaç countDocuments; Mongo'yu boğmamak için gruplar halinde çalışır.
   */
  async listCompaniesActivity(date?: string): Promise<CompanyActivityCounts[]> {
    const targetDate = date || format(new Date(), "yyyy-MM-dd");
    const companies = await this.repository.findAllCompanies();
    const ids = companies.map((c) => c._id!.toString());

    const results: CompanyActivityCounts[] = [];
    const BATCH = 20;
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = await Promise.all(
        ids.slice(i, i + BATCH).map((id) => this.repository.countDailyActivity(id, targetDate)),
      );
      results.push(...batch);
    }
    return results;
  }

  async promoteToAdmin(companyId: string, userId: string): Promise<void> {
    await this.repository.updateUserRole(userId, "admin");
    logger.info("User promoted to admin", { companyId, userId });
  }

  async demoteFromAdmin(companyId: string, userId: string): Promise<void> {
    await this.repository.updateUserRole(userId, "user");
    logger.info("User demoted from admin", { companyId, userId });
  }

  async setUserCompanyId(userId: string, companyId: string): Promise<void> {
    await this.repository.setUserCompanyId(userId, companyId);
  }

  /**
   * Delete company permanently (Sudo only)
   * 1. Drops the tenant MongoDB database (fi_<companyId>)
   * 2. Deletes all associated users from fiperde_core.users
   * 3. Deletes all company invites from fiperde_core.company_invites
   * 4. Deletes all company notes from fiperde_core.company_notes
   * 5. Deletes subscriptions from fiperde_core.subscriptions
   * 6. Deletes the company from fiperde_core.companies
   */
  async deleteCompanyPermanently(companyId: string): Promise<void> {
    const company = await this.repository.findCompanyById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }

    // Tedarikçi bağlantıları biter: sonraki aktarım silinen veritabanını yeniden oluşturmasın
    await this.supplierService.handleCompanyDeletion(companyId);

    // 1. Drop tenant database (fi_<companyId>)
    const { dropCompanyDatabase } = await import("@/config/database");
    await dropCompanyDatabase(companyId);

    // 2. Delete all users belonging to this company or listed in company.userIds
    const {
      getUsersCollection,
      getCompanyInvitesCollection,
      getCompanyNotesCollection,
      getSubscriptionCollection,
      getCompaniesCollection,
    } = await import("@/repositories/collections/core.collections");

    const usersColl = getUsersCollection();
    const invitesColl = getCompanyInvitesCollection();
    const notesColl = getCompanyNotesCollection();
    const subsColl = getSubscriptionCollection();
    const compColl = getCompaniesCollection();

    // Delete users by companyId or in userIds
    await usersColl.deleteMany({
      $or: [
        { companyId },
        { _id: { $in: company.userIds || [] } as any },
      ],
    });

    // 3. Delete company invites
    await invitesColl.deleteMany({ companyId });

    // 4. Delete company notes (companyId is ObjectId)
    await notesColl.deleteMany({ companyId: new ObjectId(companyId) as any });

    // 5. Delete subscriptions
    await subsColl.deleteMany({ companyId });

    // 6. Delete company document
    await compColl.deleteOne({ _id: new ObjectId(companyId) });

    logger.info("Company deleted permanently by sudo", { companyId, name: company.name });
  }

  // =====================
  // VENDOR MANAGEMENT (GLOBAL)
  // =====================
  // Master tedarikçide yapılan her değişiklik (tedarikçi bilgisi, ürünler, belgeler)
  // kopyalandığı firmalara da yansıtılır: bkz. propagateVendor / syncVendorToCompany.

  async listVendors(): Promise<(Vendor & { ownerCompanyName?: string })[]> {
    let vendors = await this.repository.findAllVendors();
    if (vendors.some((vendor) => vendor.copiedToCompanyIds === undefined)) {
      await this.linkLegacyCopies(vendors);
      vendors = await this.repository.findAllVendors();
    }
    const ownerIds = vendors.map((vendor) => vendor.ownerCompanyId).filter((id): id is string => !!id);
    if (ownerIds.length === 0) return vendors;
    const owners = new Map((await this.companyRepo.findByIds(ownerIds)).map((company) => [company._id.toHexString(), company.name]));
    return vendors.map((vendor) => (vendor.ownerCompanyId ? { ...vendor, ownerCompanyName: owners.get(vendor.ownerCompanyId) } : vendor));
  }

  /** Tüm master ürünler (yönetim paneli tedarikçiler sekmesi, tedarikçiye göre gruplu tablo). */
  async listProducts(): Promise<Product[]> {
    return await this.productRepo.findAll();
  }

  async getVendorWithProducts(vendorId: string): Promise<VendorWithProducts> {
    const vendor = await this.findMasterVendor(vendorId);
    const [products, companyIds] = await Promise.all([
      this.repository.findProductsByVendorId(vendorId),
      this.getCopiedCompanyIds(vendor),
    ]);

    const companies = await Promise.all(companyIds.map((id) => this.repository.findCompanyById(id)));
    const copies = companies
      .filter((company): company is Company => !!company)
      .map((company) => ({ companyId: company._id!.toString(), companyName: company.name }))
      .sort((a, b) => a.companyName.localeCompare(b.companyName, "tr"));

    const owner = vendor.ownerCompanyId ? await this.repository.findCompanyById(vendor.ownerCompanyId) : null;

    return { ...vendor, copiedToCompanyIds: companyIds, products, copies, ...(owner && { ownerCompanyName: owner.name }) };
  }

  async createVendor(
    data: Pick<Vendor, "name" | "phone" | "city" | "district" | "address" | "description">
  ): Promise<Vendor> {
    const vendor: Omit<Vendor, "_id"> = {
      name: data.name,
      phone: data.phone,
      city: data.city,
      district: data.district,
      address: data.address,
      description: data.description,
      copiedToCompanyIds: [],
      createdAt: Timestamp.now(),
    };

    return await this.vendorRepo.create(vendor);
  }

  async updateVendor(
    vendorId: string,
    data: Partial<Pick<Vendor, "name" | "phone" | "city" | "district" | "address" | "description">>
  ): Promise<Vendor> {
    // Eski kopyalar adla bulunur: ad değişmeden önce bağla.
    await this.getCopiedCompanyIds(await this.findMasterVendor(vendorId));

    // Formda boşaltılan alan (undefined) kayıttan da silinir.
    const set: Partial<Vendor> = {};
    const unset: string[] = [];
    for (const [field, value] of Object.entries(data)) {
      if (value === undefined) unset.push(field);
      else (set as Record<string, unknown>)[field] = value;
    }

    const updated = await this.vendorRepo.setFields(vendorId, set, unset);
    if (!updated) {
      throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    }

    await this.propagateVendor(vendorId);
    return updated;
  }

  /** Master tedarikçiyi siler. Firmalardaki kopyalar kalır (tekliflerde kullanılıyor olabilir). */
  async deleteVendor(vendorId: string): Promise<void> {
    this.assertNotSupplierOwned(await this.vendorRepo.findById(vendorId));
    const deleted = await this.vendorRepo.delete(vendorId);
    if (!deleted) {
      throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    }

    const [productsDeleted, documentsDeleted] = await Promise.all([
      this.productRepo.deleteByVendorId(vendorId),
      this.documentRepo.deleteByVendorId(vendorId),
    ]);

    logger.info("Vendor deleted with cascade", {
      vendorId,
      productsDeleted,
      documentsDeleted,
    });
  }

  // =====================
  // COPY / SYNC VENDOR TO COMPANY (GLOBAL -> TENANT DB)
  // =====================

  /**
   * Master tedarikçiyi ürünleri ve belgeleriyle firmaya kopyalar. Firmada zaten bir kopyası
   * varsa yeniden oluşturmaz, master'a göre günceller.
   */
  async copyVendorToCompany(vendorId: string, targetCompanyId: string): Promise<VendorSyncResult> {
    const company = await this.repository.findCompanyById(targetCompanyId);
    if (!company) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }
    const master = await this.vendorRepo.findById(vendorId);
    if (!master) {
      throw new AppError(404, "Global vendor not found", "VENDOR_NOT_FOUND");
    }
    this.assertNotSupplierOwned(master);

    const result = await this.syncVendorToCompany(master, targetCompanyId, { createIfMissing: true });
    return result!;
  }

  /**
   * Master tedarikçideki değişikliği kopyalandığı tüm firmalara yansıtır.
   * Firma kopyayı silmişse yeniden oluşturulmaz, firma listeden çıkar.
   * Bir firmadaki hata (ör. aynı adlı başka tedarikçi) diğerlerini durdurmaz.
   */
  async propagateVendor(vendorId: string): Promise<VendorSyncResult[]> {
    const master = await this.vendorRepo.findById(vendorId);
    if (!master) return [];
    // Tedarikçi firmanın kataloğu perdecilere fiyat farkıyla, bağlantılar üzerinden gider
    if (master.ownerCompanyId) {
      await this.supplierSync.requestVendorSync(vendorId);
      return [];
    }

    const companyIds = await this.getCopiedCompanyIds(master);
    const results: VendorSyncResult[] = [];

    for (const companyId of companyIds) {
      try {
        const company = await this.repository.findCompanyById(companyId);
        const result = company
          ? await this.syncVendorToCompany(master, companyId, { createIfMissing: false })
          : null;
        if (result) {
          results.push(result);
        } else {
          await this.vendorRepo.removeCopiedCompany(vendorId, companyId);
        }
      } catch (error) {
        logger.error("Failed to propagate vendor to company", error, { vendorId, companyId });
      }
    }

    return results;
  }

  /** Kataloğu tedarikçi firma yönetir: panelden kopyalanmaz, silinmez, belge eklenmez */
  private assertNotSupplierOwned(vendor: Vendor | null): void {
    if (vendor?.ownerCompanyId) {
      throw new AppError(409, "This catalog belongs to a supplier company", "SUPPLIER_OWNED_VENDOR");
    }
  }

  private async findMasterVendor(vendorId: string): Promise<Vendor> {
    const vendor = await this.vendorRepo.findById(vendorId);
    if (!vendor) {
      throw new AppError(404, "Vendor not found", "VENDOR_NOT_FOUND");
    }
    return vendor;
  }

  /** Firmadaki kopya: önce master bağıyla, yoksa (eski kopya) adla. */
  private async findCompanyCopy(master: Vendor, companyId: string): Promise<Vendor | null> {
    const masterId = master._id!.toString();
    const linked = await this.vendorRepo.findBySourceVendorId(masterId, companyId);
    if (linked) return linked;

    const vendors = await this.vendorRepo.findAll(companyId);
    return vendors.find((v) => !v.sourceVendorId && sameVendorName(v.name, master.name)) ?? null;
  }

  async syncVendorToCompany(
    master: Vendor,
    companyId: string,
    options: { createIfMissing: boolean }
  ): Promise<VendorSyncResult | null> {
    const masterId = master._id!.toString();
    let copy = await this.findCompanyCopy(master, companyId);
    let created = false;

    if (!copy) {
      if (!options.createIfMissing) return null;
      try {
        copy = await this.vendorRepo.create(
          {
            name: master.name,
            phone: master.phone,
            city: master.city,
            district: master.district,
            address: master.address,
            description: master.description,
            sourceVendorId: masterId,
            createdAt: Timestamp.now(),
          },
          companyId
        );
        created = true;
      } catch (error: any) {
        if (error?.code === 11000) {
          throw new AppError(409, "Firmada aynı adlı bir tedarikçi var", "VENDOR_NAME_EXISTS");
        }
        throw error;
      }
    } else {
      const patch = vendorPatch(master, copy);
      if (!isEmptyPatch(patch)) {
        try {
          copy = (await this.vendorRepo.setFields(copy._id!.toString(), patch.set, patch.unset, companyId)) ?? copy;
        } catch (error: any) {
          if (error?.code === 11000) {
            throw new AppError(409, "Firmada aynı adlı bir tedarikçi var", "VENDOR_NAME_EXISTS");
          }
          throw error;
        }
      }
    }

    const copyId = copy._id!.toString();
    const products = await this.syncProducts(masterId, copyId, master.name, companyId);
    const documents = await this.syncDocuments(masterId, copyId, companyId);
    await this.vendorRepo.addCopiedCompany(masterId, companyId);
    // Firmadaki açık uygulamalar bir sonraki heartbeat'te listelerini yenilesin
    await this.companyRepo.bumpCatalogVersion(companyId);

    logger.info("Vendor synced to company", { masterId, companyId, copyId, created, products, documents });
    return { companyId, vendorId: copyId, created, products, documents };
  }

  private async syncProducts(masterId: string, copyId: string, vendorName: string, companyId: string) {
    const [masterProducts, copyProducts] = await Promise.all([
      this.productRepo.findByVendorId(masterId),
      this.productRepo.findByVendorId(copyId, companyId),
    ]);
    const plan = planProductSync(masterProducts, copyProducts, vendorName);

    if (plan.toCreate.length > 0) {
      await this.productRepo.bulkCreate(
        plan.toCreate.map((product) => ({
          name: product.name,
          ...(product.code && { code: product.code }),
          price: product.price,
          currency: product.currency,
          description: product.description,
          vendorName,
          sourceProductId: product._id!.toString(),
          createdAt: Timestamp.now(),
        })) as any,
        copyId,
        companyId
      );
    }
    const now = Timestamp.now();
    await this.productRepo.bulkSetFields(
      plan.toUpdate.map((update) => ({ ...update, set: { ...update.set, updatedAt: now } })),
      companyId
    );
    if (plan.toDelete.length > 0) {
      await this.productRepo.bulkDelete(plan.toDelete, copyId, companyId);
    }

    return { created: plan.toCreate.length, updated: plan.toUpdate.length, deleted: plan.toDelete.length };
  }

  private async syncDocuments(masterId: string, copyId: string, companyId: string) {
    const [masterDocuments, copyDocuments] = await Promise.all([
      this.documentRepo.findAllByVendorId(masterId),
      this.documentRepo.findAllByVendorId(copyId, companyId),
    ]);
    const plan = planDocumentSync(masterDocuments, copyDocuments);

    for (const sourceDocumentId of plan.toCreate) {
      const source = await this.documentRepo.findById(sourceDocumentId);
      if (!source) continue;
      const { _id, vendorId, ...document } = source;
      await this.documentRepo.create(
        { ...document, uploadedAt: Timestamp.now(), sourceDocumentId } as any,
        copyId,
        companyId
      );
    }
    for (const link of plan.toLink) {
      await this.documentRepo.setSourceDocumentId(link.documentId, link.sourceDocumentId, companyId);
    }
    for (const documentId of plan.toDelete) {
      await this.documentRepo.delete(documentId, companyId);
    }

    return { created: plan.toCreate.length, deleted: plan.toDelete.length };
  }

  /** Master'ın kopyalandığı firmalar; eski kopyalar ilk sorguda adla bulunup bağlanır. */
  private async getCopiedCompanyIds(master: Vendor): Promise<string[]> {
    if (master.copiedToCompanyIds !== undefined) return master.copiedToCompanyIds;
    await this.linkLegacyCopies([master]);
    return (await this.vendorRepo.findById(master._id!.toString()))?.copiedToCompanyIds ?? [];
  }

  /**
   * `sourceVendorId` gelmeden önce yapılmış kopyaları bir kereliğine bağlar: her firmada master ile
   * aynı adlı tedarikçiyi, ürünlerini (kod+ad) ve belgelerini (dosya adı+boyut) master'a bağlar.
   * Değerlere dokunmaz; yalnızca bağ yazılır, sonraki değişiklikler yansır.
   */
  private async linkLegacyCopies(masters: Vendor[]): Promise<void> {
    const pending = masters.filter((vendor) => vendor.copiedToCompanyIds === undefined);
    if (pending.length === 0) return;

    const found = new Map<string, string[]>(pending.map((vendor) => [vendor._id!.toString(), []]));
    const companies = await this.repository.findAllCompanies();

    for (const company of companies) {
      const companyId = company._id!.toString();
      try {
        const companyVendors = await this.vendorRepo.findAll(companyId);
        for (const master of pending) {
          const masterId = master._id!.toString();
          const copy =
            companyVendors.find((v) => v.sourceVendorId === masterId) ??
            companyVendors.find((v) => !v.sourceVendorId && sameVendorName(v.name, master.name));
          if (!copy) continue;

          found.get(masterId)!.push(companyId);
          const copyId = copy._id!.toString();
          if (copy.sourceVendorId !== masterId) {
            await this.vendorRepo.setFields(copyId, { sourceVendorId: masterId }, [], companyId);
          }

          const [masterProducts, copyProducts] = await Promise.all([
            this.productRepo.findByVendorId(masterId),
            this.productRepo.findByVendorId(copyId, companyId),
          ]);
          const links = planProductSync(masterProducts, copyProducts, copy.name).toUpdate
            .filter((update) => update.set.sourceProductId)
            .map((update) => ({ productId: update.productId, set: { sourceProductId: update.set.sourceProductId }, unset: [] }));
          await this.productRepo.bulkSetFields(links, companyId);

          const [masterDocuments, copyDocuments] = await Promise.all([
            this.documentRepo.findAllByVendorId(masterId),
            this.documentRepo.findAllByVendorId(copyId, companyId),
          ]);
          for (const link of planDocumentSync(masterDocuments, copyDocuments).toLink) {
            await this.documentRepo.setSourceDocumentId(link.documentId, link.sourceDocumentId, companyId);
          }
        }
      } catch (error) {
        logger.error("Failed to link legacy vendor copies", error, { companyId });
      }
    }

    for (const [masterId, companyIds] of found) {
      await this.vendorRepo.setCopiedCompanies(masterId, companyIds);
    }
    logger.info("Legacy vendor copies linked", { vendors: found.size });
  }

  // =====================
  // VENDOR DOCUMENTS (GLOBAL)
  // =====================

  async listVendorDocuments(vendorId: string): Promise<VendorDocumentMetadata[]> {
    return await this.documentRepo.findAllByVendorId(vendorId);
  }

  async uploadVendorDocument(
    vendorId: string,
    uploader: { id: string; name: string },
    file: { filename: string; mimeType: string; data: Buffer; title?: string; description?: string }
  ): Promise<VendorDocumentMetadata> {
    const vendor = await this.findMasterVendor(vendorId);
    this.assertNotSupplierOwned(vendor);
    await this.getCopiedCompanyIds(vendor);

    if (!ALLOWED_DOCUMENT_MIME_TYPES.includes(file.mimeType as any)) {
      throw new AppError(400, "Invalid file type. Only PDF and Excel files are allowed.", "INVALID_FILE_TYPE");
    }

    const created = await this.documentRepo.create(
      {
        title: file.title || file.filename,
        description: file.description || "",
        uploadedAt: Timestamp.now(),
        uploaderId: uploader.id,
        uploaderName: uploader.name,
        filename: file.filename,
        mimeType: file.mimeType,
        size: file.data.length,
        data: new Binary(file.data),
      } as any,
      vendorId
    );

    await this.propagateVendor(vendorId);
    const { data, ...metadata } = created;
    return metadata;
  }

  async deleteVendorDocument(documentId: string): Promise<void> {
    const document = await this.documentRepo.findById(documentId);
    if (!document) {
      throw new AppError(404, "Document not found", "DOCUMENT_NOT_FOUND");
    }
    const vendorId = document.vendorId.toString();
    await this.getCopiedCompanyIds(await this.findMasterVendor(vendorId));

    await this.documentRepo.delete(documentId);
    await this.propagateVendor(vendorId);
  }

  // =====================
  // PRODUCT MANAGEMENT (GLOBAL)
  // =====================
  // Her değişiklikten önce eski kopyalar bağlanır (ürün adı/kodu değişmeden),
  // sonra değişiklik kopyalara yansıtılır.

  private async prepareVendorChange(vendorId: string): Promise<Vendor> {
    const vendor = await this.findMasterVendor(vendorId);
    await this.getCopiedCompanyIds(vendor);
    return vendor;
  }

  private async findMasterProduct(productId: string): Promise<Product> {
    const product = await this.productRepo.findById(productId);
    if (!product) {
      throw new AppError(404, "Product not found", "PRODUCT_NOT_FOUND");
    }
    return product;
  }

  async createProduct(
    vendorId: string,
    data: Pick<Product, "name" | "code" | "price" | "currency" | "description">
  ): Promise<Product> {
    const vendor = await this.prepareVendorChange(vendorId);

    const { code, ...rest } = data;
    const productData: Omit<Product, "_id" | "vendorId"> & { vendorName?: string } = {
      ...rest,
      ...(code && { code }),
      vendorName: vendor.name,
      createdAt: Timestamp.now(),
    };

    const product = await this.productRepo.create(productData as any, vendorId);
    await this.propagateVendor(vendorId);
    return product;
  }

  async updateProduct(
    productId: string,
    data: Partial<Pick<Product, "name" | "code" | "price" | "currency" | "description">>
  ): Promise<Product> {
    const vendorId = (await this.findMasterProduct(productId)).vendorId?.toString();
    if (vendorId) await this.prepareVendorChange(vendorId);

    // Boşaltılan alan (ör. açıklama) kayıttan silinir
    const set: Partial<Product> = { updatedAt: Timestamp.now() };
    const unset: string[] = [];
    for (const [field, value] of Object.entries(data)) {
      if (value === undefined) unset.push(field);
      else (set as Record<string, unknown>)[field] = value;
    }
    await this.productRepo.bulkSetFields([{ productId, set, unset }]);
    const updated = await this.productRepo.findById(productId);
    if (!updated) {
      throw new AppError(404, "Product not found", "PRODUCT_NOT_FOUND");
    }

    if (vendorId) await this.propagateVendor(vendorId);
    return updated;
  }

  async deleteProduct(productId: string): Promise<void> {
    const vendorId = (await this.findMasterProduct(productId)).vendorId?.toString();
    if (vendorId) await this.prepareVendorChange(vendorId);

    const deleted = await this.productRepo.delete(productId);
    if (!deleted) {
      throw new AppError(404, "Product not found", "PRODUCT_NOT_FOUND");
    }

    logger.info("Product deleted", { productId });
    if (vendorId) await this.propagateVendor(vendorId);
  }

  async bulkCreateProducts(
    vendorId: string,
    products: Pick<Product, "name" | "code" | "price" | "currency" | "description">[]
  ): Promise<Product[]> {
    const vendor = await this.prepareVendorChange(vendorId);

    const productsData = products.map(({ code, ...p }) => ({
      ...p,
      ...(code && { code }),
      vendorName: vendor.name,
      createdAt: Timestamp.now(),
    }));

    const created = await this.productRepo.bulkCreate(productsData as any, vendorId);
    await this.propagateVendor(vendorId);
    return created;
  }

  async bulkDeleteProducts(
    vendorId: string,
    productIds: string[]
  ): Promise<number> {
    await this.prepareVendorChange(vendorId);
    const deletedCount = await this.productRepo.bulkDelete(productIds, vendorId);
    logger.info("Products bulk deleted", { vendorId, requestedCount: productIds.length, deletedCount });
    await this.propagateVendor(vendorId);
    return deletedCount;
  }

  async bulkUpdateProducts(
    vendorId: string,
    updates: { productId: string; data: Partial<Pick<Product, "name" | "code" | "price" | "currency" | "description">> }[]
  ): Promise<number> {
    await this.prepareVendorChange(vendorId);
    const now = Timestamp.now();
    const modifiedCount = await this.productRepo.bulkUpdate(
      updates.map((update) => ({ ...update, data: { ...update.data, updatedAt: now } })),
      vendorId
    );
    logger.info("Products bulk updated", { vendorId, requestedCount: updates.length, modifiedCount });
    await this.propagateVendor(vendorId);
    return modifiedCount;
  }

  // =====================
  // COMPANY DETAIL (FOR MANAGEMENT PANEL)
  // =====================

  /**
   * Get full company detail with users, subscription, notes, and daily activity.
   * @param companyId - The company ID
   * @param date - Optional date in YYYY-MM-DD format, defaults to today (Turkey timezone)
   */
  async getCompanyDetail(companyId: string, date?: string): Promise<CompanyDetail> {
    const targetDate = date || format(new Date(), "yyyy-MM-dd");

    const company = await this.repository.findCompanyById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }

    const [users, subscription, companyNotes, dailyActivity, activeDealerCount] = await Promise.all([
      this.repository.findUsersByIds(company.userIds),
      this.subscriptionRepo.findByCompanyId(companyId),
      this.companyNoteRepo.findByCompanyId(companyId),
      this.repository.findDailyActivity(companyId, targetDate),
      company.isSupplier ? this.supplierService.countActiveDealers(companyId) : undefined,
    ]);

    return {
      ...company,
      users,
      subscription,
      companyNotes,
      activeDealerCount,
      dailyActivity: {
        ...dailyActivity,
        // Teklif toplamları teklif ekranlarıyla aynı kuralla (computeQuoteSummary) döner
        quotes: dailyActivity.quotes.map((q) => ({ ...q, ...computeQuoteSummary(q.rooms, q.discountPercent, q.discountFixedAmount) })),
      },
    };
  }

  // =====================
  // COMPANY NOTE MANAGEMENT
  // =====================

  async createCompanyNote(
    companyId: string,
    userId: string,
    noteText: string
  ): Promise<CompanyNoteDb> {
    const company = await this.repository.findCompanyById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }

    const validated = createCompanyNoteSchema.parse({
      companyId: new ObjectId(companyId),
      userId,
      note: noteText,
      createdAt: Timestamp.now(),
    });

    const note: CompanyNoteDb = {
      _id: new ObjectId(),
      ...validated,
    };

    return await this.companyNoteRepo.create(note);
  }

  async getCompanyNote(id: string): Promise<CompanyNoteDb> {
    const note = await this.companyNoteRepo.findById(id);
    if (!note) {
      throw new AppError(404, "Company note not found", "COMPANY_NOTE_NOT_FOUND");
    }
    return note;
  }

  async listCompanyNotes(companyId: string): Promise<CompanyNoteDb[]> {
    const company = await this.repository.findCompanyById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }

    return await this.companyNoteRepo.findByCompanyId(companyId);
  }

  async updateCompanyNote(
    id: string,
    noteText: string
  ): Promise<CompanyNoteDb> {
    const exists = await this.companyNoteRepo.findById(id);
    if (!exists) {
      throw new AppError(404, "Company note not found", "COMPANY_NOTE_NOT_FOUND");
    }

    const validated = updateCompanyNoteSchema.parse({
      note: noteText,
    });

    const updated = await this.companyNoteRepo.update(id, {
      ...validated,
      updatedAt: Timestamp.now(),
    });

    if (!updated) {
      throw new AppError(500, "Failed to update company note", "UPDATE_FAILED");
    }

    return updated;
  }

  async deleteCompanyNote(id: string): Promise<void> {
    const exists = await this.companyNoteRepo.findById(id);
    if (!exists) {
      throw new AppError(404, "Company note not found", "COMPANY_NOTE_NOT_FOUND");
    }

    const deleted = await this.companyNoteRepo.delete(id);
    if (!deleted) {
      throw new AppError(500, "Failed to delete company note", "DELETE_FAILED");
    }
  }
}

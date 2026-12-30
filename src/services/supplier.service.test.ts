import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import {Timestamp} from "firebase-admin/firestore";
import {ObjectId} from "mongodb";
import {dealerKey, phoneKey, type StoredSupplierLink} from "@/repositories/supplier-link.repository";
import {SupplierService} from "@/services/supplier.service";
import {freeVendorName, SupplierSyncService} from "@/services/supplier-sync.service";
import type {PriceRule} from "@/types/supplier/supplier_link";
import {logger} from "@/utils/logger";

/** Tekil anahtarları ve koşullu durum değişimini Mongo gibi uygulayan bellek içi depo */
class MemoryLinks {
  rows: StoredSupplierLink[] = [];
  private assertUnique(row: StoredSupplierLink) {
    for (const key of ["openPhoneKey", "openDealerKey"] as const) {
      if (row[key] && this.rows.some((other) => other !== row && !other._id.equals(row._id) && other[key] === row[key])) throw {code: 11000};
    }
  }
  async create(link: any) {
    const row = {...link, _id: new ObjectId()};
    this.assertUnique(row);
    this.rows.push(row);
    return {...row};
  }
  private find(id: ObjectId | string) {
    return this.rows.find((row) => row._id.equals(id as any));
  }
  async findById(id: string) {
    const row = this.find(id);
    return row ? {...row} : null;
  }
  async findByVendorId(vendorId: string, statuses: string[]) {
    return this.rows.filter((r) => r.vendorId === vendorId && statuses.includes(r.status));
  }
  async findPendingByPhones(phones: string[]) {
    return this.rows.filter((r) => phones.includes(r.invitedPhone) && r.status === "pending" && !r.dealerRejectedAt);
  }
  async findByDealer(companyId: string, statuses: string[]) {
    return this.rows.filter((r) => r.dealerCompanyId === companyId && statuses.includes(r.status));
  }
  async changeStatus(id: ObjectId, from: string, to: any, set: any = {}, unset: string[] = []) {
    const row = this.find(id)!;
    if (row.status !== from) return false;
    this.assertUnique({...row, ...set});
    Object.assign(row, set, {status: to});
    const closed = ["pending", "awaiting_approval", "active"].includes(to) ? [] : ["openPhoneKey", "openDealerKey"];
    for (const field of [...unset, ...closed]) delete (row as any)[field];
    return true;
  }
  async markRejectedByDealer(id: ObjectId) {
    const row = this.find(id)!;
    if (row.status !== "pending" || row.dealerRejectedAt) return false;
    row.dealerRejectedAt = Timestamp.now();
    return true;
  }
  async setRule(id: ObjectId, rule: PriceRule) {
    this.find(id)!.rule = rule;
    return true;
  }
  async requestSync(filter: any) {
    const rows = this.rows.filter((r) => r.status === "active" && (filter._id ? r._id.equals(filter._id) : r.vendorId === filter.vendorId));
    for (const row of rows) Object.assign(row, {syncRev: (row.syncRev ?? 0) + 1, syncStatus: "pending"});
    return rows;
  }
  async finishSync(id: ObjectId, syncRev: number, syncStatus: any) {
    const row = this.find(id)!;
    if (row.syncRev !== syncRev) return false;
    row.syncStatus = syncStatus;
    if (syncStatus === "ok") delete row.merge;
    return true;
  }
}

class MemoryApplications {
  rows: any[] = [];
  async create(row: any) {
    if (this.rows.some((other) => other.openKey && other.openKey === row.openKey)) throw {code: 11000};
    this.rows.push({...row, _id: new ObjectId()});
    return {...this.rows.at(-1)};
  }
  async findById(id: string) {
    return this.rows.find((row) => String(row._id) === id) ?? null;
  }
  async findPendingBySupplierPhone(phone: string) {
    return this.rows.filter((row) => row.supplierPhone === phone && row.status === "pending");
  }
  async findByDealer(companyId: string) {
    return this.rows.filter((row) => row.dealerCompanyId === companyId).toReversed();
  }
  async close(id: ObjectId, status: string) {
    const row = this.rows.find((item) => item._id.equals(id));
    if (row?.status !== "pending") return false;
    // Mongo, Timestamp'i sınıf örneği olarak değil düz nesne olarak döner
    const {seconds, nanoseconds} = Timestamp.now();
    Object.assign(row, {status, updatedAt: {_seconds: seconds, _nanoseconds: nanoseconds}, openKey: undefined});
    return true;
  }
}

/** `companyId` başına ayrı koleksiyon; companyId yoksa master */
class MemoryTenants<T extends {_id?: ObjectId}> {
  data = new Map<string, T[]>();
  in(companyId = "master") {
    if (!this.data.has(companyId)) this.data.set(companyId, []);
    return this.data.get(companyId)!;
  }
  patch(id: string, set: any, unset: string[] = [], companyId?: string) {
    const row = this.in(companyId).find((r) => String(r._id) === id) as any;
    if (!row) return null;
    Object.assign(row, set);
    for (const field of unset) delete row[field];
    return {...row};
  }
}

const supplierId = new ObjectId().toHexString();
const dealerA = new ObjectId().toHexString();
const dealerB = new ObjectId().toHexString();
const user = (id: string, companyId: string | undefined, phoneNumber: string, role = "admin") => ({_id: id, companyId, phoneNumber, role}) as any;
const seller = user("s", supplierId, "+905320000001");
const adminA = user("a", dealerA, "+905320000002");
const workerA = user("aw", dealerA, "+905320000003", "user");
const adminB = user("b", dealerB, "+905320000004");
const homeless = user("h", undefined, "+905320000005", "user");

describe("SupplierService", () => {
  let links: MemoryLinks;
  let applications: MemoryApplications;
  let vendors: MemoryTenants<any>;
  let products: MemoryTenants<any>;
  let companies: Map<string, any>;
  let bumps: string[];
  let failingCompany: string | null;
  let service: SupplierService;

  beforeEach(async () => {
    for (const level of ["info", "warn", "error"] as const) spyOn(logger, level).mockImplementation(() => {});
    links = new MemoryLinks();
    applications = new MemoryApplications();
    vendors = new MemoryTenants();
    products = new MemoryTenants();
    bumps = [];
    failingCompany = null;
    companies = new Map([
      [supplierId, {_id: new ObjectId(supplierId), name: "Örnek Kumaş", creatorUserId: seller._id}],
      [dealerA, {_id: new ObjectId(dealerA), name: "Ay Perde"}],
      [dealerB, {_id: new ObjectId(dealerB), name: "Gün Perde"}],
    ]);
    const users = [seller, adminA, workerA, adminB, homeless];

    const vendorRepo = {
      create: async (v: any, companyId?: string) => {
        const row = {...v, _id: new ObjectId()};
        vendors.in(companyId).push(row);
        return {...row};
      },
      findById: async (id: string, companyId?: string) => vendors.in(companyId).find((v) => String(v._id) === id) ?? null,
      findByIds: async (ids: string[]) => vendors.in().filter((v) => ids.includes(String(v._id))),
      findAll: async (companyId?: string) => [...vendors.in(companyId)],
      findAllByOwnerCompanyId: async (id: string) => vendors.in().filter((v) => v.ownerCompanyId === id),
      delete: async (id: string, companyId = "master") => void vendors.data.set(companyId, vendors.in(companyId).filter((v) => String(v._id) !== id)),
      findBySourceVendorId: async (id: string, companyId: string) => vendors.in(companyId).find((v) => v.sourceVendorId === id) ?? null,
      setFields: async (id: string, set: any, unset: string[], companyId?: string) => vendors.patch(id, set, unset, companyId),
    };
    const byVendor = (vendorId: string, companyId?: string) => products.in(companyId).filter((p) => String(p.vendorId) === vendorId);
    const productRepo = {
      findById: async (id: string) => products.in().find((p) => String(p._id) === id) ?? null,
      findByVendorId: async (id: string, companyId?: string) => byVendor(id, companyId).map((p) => ({...p})),
      bulkCreate: async (rows: any[], vendorId: string, companyId?: string) => {
        if (companyId && companyId === failingCompany) throw new Error("tenant down");
        const created = rows.map((row) => ({...row, vendorId: new ObjectId(vendorId), _id: new ObjectId()}));
        products.in(companyId).push(...created);
        return created;
      },
      bulkSetFields: async (updates: any[], companyId?: string) => updates.forEach((u) => products.patch(u.productId, u.set, u.unset, companyId)),
      bulkDelete: async (ids: string[], _v: string, companyId?: string) =>
        products.data.set(companyId!, products.in(companyId).filter((p) => !ids.includes(String(p._id)))),
      update: async (id: string, set: any, companyId?: string, unset: string[] = []) => products.patch(id, set, unset, companyId),
      setCategory: async (companyId: string | undefined, ids: string[], categoryId: string | null) =>
        ids.filter((id) => products.patch(id, categoryId ? {categoryId} : {}, categoryId ? [] : ["categoryId"], companyId)).length,
      delete: async (id: string) => products.data.set("master", products.in().filter((p) => String(p._id) !== id)),
      deleteByVendorId: async (id: string, companyId = "master") =>
        void products.data.set(companyId, products.in(companyId).filter((p) => String(p.vendorId) !== id)),
      clearSource: async (vendorId: string, companyId: string) => byVendor(vendorId, companyId).forEach((p) => delete p.sourceProductId),
    };
    const companyRepo = {
      findById: async (id: string) => companies.get(id) ?? null,
      findByIds: async (ids: string[]) => ids.flatMap((id) => companies.get(id) ?? []),
      update: async (id: string, set: any, unset: string[] = []) => {
        const company = Object.assign(companies.get(id), set);
        for (const field of unset) delete company[field];
        return company;
      },
      bumpCatalogVersion: async (id: string) => void bumps.push(id),
    };
    const userRepo = {
      findById: async (id: string) => users.find((u) => u._id === id) ?? null,
      findByPhoneNumber: async (phone: string) => users.find((u) => u.phoneNumber === phone) ?? null,
      findByCompanyId: async (id: string) => users.filter((u) => u.companyId === id),
    };
    const sync = new SupplierSyncService(links as any, vendorRepo as any, productRepo as any, companyRepo as any, [1, 1]);
    const photos = {listByProduct: async () => photoIds};
    service = new SupplierService(links as any, vendorRepo as any, productRepo as any, companyRepo as any, userRepo as any, {deleteByVendorId: async () => 0} as any, sync, photos as any, applications as any);
    photoIds.clear();
    await service.setSupplier(supplierId, true);
  });

  const photoIds = new Map<string, string[]>();
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      if (!links.rows.some((r) => r.status === "active" && r.syncStatus === "pending")) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error("sync did not settle");
  };
  const catalogs = () => service.requireCatalogs(seller);
  const catalog = async () => (await catalogs())[0]!;
  const none: PriceRule = {type: "none"};
  const plusTwo: PriceRule = {type: "amount", direction: "increase", amounts: {TRY: 2}};
  const addTul = async (price = 10) => service.addProducts(await catalog(), [{name: "Tül", code: "T1", price, currency: "TRY"}]);
  const invite = async (phone: string, rule: PriceRule = none) => service.inviteDealer({phone, label: "Perdeci", catalogs: [{vendor: await catalog(), rule}]});
  const connect = async (admin: any, rule: PriceRule = none, sameName?: "merge" | "separate") => {
    const {_id} = await invite(admin.phoneNumber, rule);
    await service.acceptInvite(admin, _id, sameName);
    await service.approveDealer(await catalogs(), _id);
    await settled();
    return _id;
  };
  const pricesIn = (companyId: string) => products.in(companyId).map((p) => p.price);

  it("opens the catalog once, with a list price copy in the supplier's own company", async () => {
    await addTul();
    await settled();
    expect(pricesIn(supplierId)).toEqual([10]);
    expect(vendors.in(supplierId)[0].supplierLink).toBe("own");
    await service.setSupplier(supplierId, true);
    expect(vendors.in()).toHaveLength(1);
    expect(links.rows).toHaveLength(1);
    expect(await service.listDealers(await catalogs())).toEqual([]);
  });

  it("shows dealers the catalog name instead of the company name", async () => {
    await service.setSupplier(dealerB, true, false, "İkinci Katalog");
    await settled();
    expect(companies.get(dealerB).name).toBe("Gün Perde");
    expect(vendors.in(dealerB)[0].name).toBe("İkinci Katalog");
    const [second] = await service.requireCatalogs(adminB);
    await service.inviteDealer({phone: adminA.phoneNumber, label: "Ay", catalogs: [{vendor: second!, rule: none}]});
    const invites = await service.listInvites(adminA);
    expect(invites[0]!.supplierName).toBe("İkinci Katalog");
    expect(JSON.stringify(invites)).not.toContain("Gün Perde");
  });

  it("renames the old catalog when supplier is turned on again with a name, and keeps the name without one", async () => {
    await service.setSupplier(supplierId, false);
    await service.setSupplier(supplierId, true, true, "İkinci Katalog");
    await settled();
    expect(vendors.in()).toHaveLength(1);
    expect(vendors.in(supplierId).map((v) => [v.name, v.supplierLink])).toEqual([["İkinci Katalog", "own"]]);
    await service.setSupplier(supplierId, true, false);
    expect((await catalog()).name).toBe("İkinci Katalog");
  });

  it("opens a scanned catalog product only for the supplier's own admin", async () => {
    await addTul();
    const productId = String(products.in()[0]._id);
    expect(await service.findCatalogProductId(seller, productId)).toBe(productId);
    expect(await service.findCatalogProductId({...seller, role: "user"}, productId)).toBeUndefined();
    expect(await service.findCatalogProductId(adminA, productId)).toBeUndefined();
    await service.setSupplier(dealerB, true);
    expect(await service.findCatalogProductId(adminB, productId)).toBeUndefined();
    await expect(service.addPhoto((await service.requireCatalogs(adminB))[0]!, productId, null)).rejects.toMatchObject({statusCode: 404});
  });

  it("lets only admins of supplier companies in", async () => {
    await expect(service.requireCatalogs(adminA)).rejects.toMatchObject({statusCode: 403});
    await expect(service.requireCatalogs({...seller, role: "user"})).rejects.toMatchObject({statusCode: 403});
  });

  it("sends each dealer its own price and nothing before the approval", async () => {
    await addTul();
    const {_id} = await invite(adminA.phoneNumber, plusTwo);
    await service.acceptInvite(adminA, _id);
    expect(vendors.in(dealerA)).toEqual([]);
    await service.approveDealer(await catalogs(), _id);
    await connect(adminB, {type: "percent", direction: "increase", value: 15});
    expect(pricesIn(dealerA)).toEqual([12]);
    expect(pricesIn(dealerB)).toEqual([11.5]);
    // Liste fiyatı ve fark perdecinin veritabanında yok
    const stored = JSON.stringify([vendors.in(dealerA), products.in(dealerA)]);
    expect(stored).not.toMatch(/rule|amounts|"price":10\b|ownerCompanyId|copiedToCompanyIds/);
  });

  it("recalculates on a list price or rule change, keeping the dealer's own fields", async () => {
    await addTul();
    const linkId = await connect(adminA, plusTwo);
    Object.assign(products.in(dealerA)[0], {salePrice: 30, vatRate: 20});
    const [product] = (await service.getCatalog(await catalog(), await catalogs())).products;
    photoIds.set(String(product!._id), ["f1", "f2"]);
    expect((await service.getCatalog(await catalog(), await catalogs())).products[0]).toMatchObject({photos: ["f1", "f2"]});
    await service.updateProduct(await catalog(), product!._id, {name: "Tül", code: "T1", price: 20, currency: "TRY"});
    await settled();
    expect(products.in(dealerA)[0]).toMatchObject({price: 22, salePrice: 30, vatRate: 20});
    await service.updateRule(await catalog(), linkId, {type: "percent", direction: "discount", value: 10});
    await settled();
    expect(pricesIn(dealerA)).toEqual([18]);
    await service.deleteProduct(await catalog(), product!._id);
    await settled();
    expect(pricesIn(dealerA)).toEqual([]);
  });

  it("sends the supplier's group to the dealers and keeps it when the field is missing", async () => {
    await service.addProducts(await catalog(), [{name: "Işık", price: 10, currency: "TRY", categoryId: "stor"}, {name: "Kadife", price: 10, currency: "TRY"}]);
    await connect(adminA, plusTwo);
    const groups = () => Object.fromEntries(products.in(dealerA).map((p) => [p.name, p.categoryId]));
    expect(groups()).toEqual({Işık: "stor", Kadife: undefined});

    const [light, velvet] = products.in().map((p) => String(p._id));
    await service.updateProduct(await catalog(), light!, {name: "Işık", price: 12, currency: "TRY"});
    await settled();
    expect(groups().Işık).toBe("stor");
    await service.updateProduct(await catalog(), light!, {name: "Işık", price: 12, currency: "TRY", categoryId: null});
    await settled();
    expect(groups().Işık).toBeUndefined();

    expect(await service.assignCategories(await catalog(), [{categoryId: "fon", productIds: [velvet!]}])).toBe(1);
    await settled();
    expect(groups()).toEqual({Işık: undefined, Kadife: "fon"});
    const foreign = new ObjectId().toHexString();
    await expect(service.assignCategories(await catalog(), [{categoryId: "tul", productIds: [light!, foreign]}])).rejects.toMatchObject({statusCode: 404});
    expect(products.in().map((p) => p.categoryId)).toEqual([undefined, "fon"]);
  });

  describe("adjustPrices", () => {
    const seen = () => products.in().map((p) => ({_id: String(p._id), price: p.price}));
    const list = () => products.in().map((p) => p.price);
    beforeEach(async () => {
      await service.addProducts(await catalog(), [{name: "Tül", price: 150, currency: "TRY"}, {name: "Fon", price: 10.05, currency: "TRY"}, {name: "Stor", price: 8, currency: "USD"}]);
    });

    it("applies a percent or an amount to the selected products only and reprices the dealers", async () => {
      await connect(adminA, plusTwo);
      expect(await service.adjustPrices(await catalog(), seen().slice(0, 2), {type: "percent", direction: "discount", value: 10})).toBe(2);
      expect(list()).toEqual([135, 9.05, 8]);
      await settled();
      expect(pricesIn(dealerA).toSorted((a, b) => a - b)).toEqual([8, 11.05, 137]);
      // Tutarı yazılmayan para birimi değişmez
      expect(await service.adjustPrices(await catalog(), seen(), {type: "amount", direction: "increase", amounts: {TRY: 5}})).toBe(2);
      expect(list()).toEqual([140, 14.05, 8]);
    });

    it("does not apply the same request twice", async () => {
      const request = seen();
      const raise = {type: "percent", direction: "increase", value: 10} as const;
      const results = await Promise.allSettled([service.adjustPrices(await catalog(), request, raise), service.adjustPrices(await catalog(), request, raise)]);
      expect(results.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
      expect(list()).toEqual([165, 11.06, 8.8]);
      await expect(service.adjustPrices(await catalog(), request, raise)).rejects.toMatchObject({statusCode: 409, code: "CATALOG_PRICES_CHANGED"});
    });

    it("changes nothing when a price would reach zero, at the list or at a dealer, or a product is not in the catalog", async () => {
      const before = list();
      await expect(service.adjustPrices(await catalog(), seen(), {type: "amount", direction: "discount", amounts: {TRY: 10.05}})).rejects.toMatchObject({
        code: "RULE_PRICE_TOO_LOW",
        details: {products: ["Fon"]},
      });
      await invite(adminA.phoneNumber, {type: "amount", direction: "discount", amounts: {TRY: 5}});
      await expect(service.adjustPrices(await catalog(), seen(), {type: "percent", direction: "discount", value: 60})).rejects.toMatchObject({code: "PRICE_TOO_LOW_FOR_DEALERS"});
      const foreign = {_id: new ObjectId().toHexString(), price: 1};
      await expect(service.adjustPrices(await catalog(), [...seen(), foreign], {type: "percent", direction: "discount", value: 1})).rejects.toMatchObject({statusCode: 404});
      expect(list()).toEqual(before);
    });
  });

  it("rejects prices and rules that reach zero, naming the dealers or the products", async () => {
    await addTul();
    await expect(invite(adminA.phoneNumber, {type: "amount", direction: "discount", amounts: {TRY: 10}})).rejects.toMatchObject({
      code: "RULE_PRICE_TOO_LOW",
      details: {products: ["Tül"]},
    });
    await invite(adminA.phoneNumber, {type: "amount", direction: "discount", amounts: {TRY: 5}});
    await expect(addTul(5)).rejects.toMatchObject({code: "PRICE_TOO_LOW_FOR_DEALERS", details: {dealers: ["Perdeci"]}});
  });

  it("answers the same for registered and unregistered numbers, and shows the dealer's rejection", async () => {
    const registered = await invite(adminA.phoneNumber);
    const unknown = await invite("0532 000 00 99");
    expect(Object.keys(registered)).toEqual(Object.keys(unknown));
    expect(registered.dealerId).toBe(registered._id); // davetin kendi kimliği, perdeciyi ele vermez
    expect({...registered, _id: "", dealerId: "", phone: ""}).toEqual({...unknown, _id: "", dealerId: "", phone: ""});
    await service.rejectInvite(adminA, registered._id);
    expect(await service.listInvites(adminA)).toEqual([]);
    const row = (await service.listDealers(await catalogs())).find((r) => r._id === registered._id)!;
    expect(row).toEqual({...registered, rejected: true});
    expect(bumps.at(-1)).toBe(supplierId);
    await expect(service.acceptInvite(adminA, registered._id)).rejects.toMatchObject({code: "INVITE_NOT_PENDING"});
  });

  it("replaces a rejected invite when the dealer is invited again, and lets it be removed", async () => {
    const first = await invite(adminA.phoneNumber);
    await service.rejectInvite(adminA, first._id);
    const second = await invite(adminA.phoneNumber);
    const rows = async () => (await service.listDealers(await catalogs())).map((r) => [r._id, r.rejected]);
    expect(await rows()).toEqual([[second._id, undefined]]);
    expect(await service.listInvites(adminA)).toHaveLength(1);
    await service.rejectInvite(adminA, second._id);
    await service.cancelInvite(await catalog(), second._id);
    expect(await rows()).toEqual([]);
  });

  it("invites again to a rejected catalog only when it is chosen", async () => {
    const second = (await service.createCatalog(seller, "İkinci Katalog"))._id;
    const secondVendor = service.pickCatalog(await catalogs(), second);
    const linkId = await connect(adminA);
    const {_id} = await service.inviteDealer({phone: adminA.phoneNumber, label: "Ay", catalogs: [{vendor: secondVendor, rule: none}]});
    await service.rejectInvite(adminA, _id);
    const own = {vendor: await catalog(), rule: none};
    await service.setDealerCatalogs(await catalogs(), linkId, [own]);
    const row = async () => (await service.listDealers(await catalogs())).find((r) => r.catalogId === second);
    expect(await row()).toMatchObject({_id, rejected: true});
    await service.setDealerCatalogs(await catalogs(), linkId, [own, {vendor: secondVendor, rule: none}]);
    expect((await row())!.rejected).toBeUndefined();
    expect(await service.listInvites(adminA)).toHaveLength(1);
  });

  it("refuses a second open invite and the supplier's own team, allows inviting again after it closed", async () => {
    const {_id} = await invite(adminA.phoneNumber);
    await expect(invite("0532 000 00 02")).rejects.toMatchObject({code: "ALREADY_INVITED"});
    await expect(invite(seller.phoneNumber)).rejects.toMatchObject({code: "OWN_COMPANY"});
    await service.cancelInvite(await catalog(), _id);
    await expect(service.acceptInvite(adminA, _id)).rejects.toMatchObject({code: "INVITE_NOT_PENDING"});
    await invite(adminA.phoneNumber);
  });

  it("shows a worker's invite to the admin; only the admin can accept", async () => {
    const {_id} = await invite(workerA.phoneNumber);
    expect(await service.listInvites(workerA)).toHaveLength(1);
    expect(await service.listInvites(adminA)).toHaveLength(1);
    expect(await service.listInvites(adminB)).toEqual([]);
    await expect(service.acceptInvite(workerA, _id)).rejects.toMatchObject({statusCode: 403, code: "ADMIN_ONLY"});
    await expect(service.acceptInvite(adminB, _id)).rejects.toMatchObject({statusCode: 403, code: "INVITE_NOT_FOR_YOU"});
    await service.acceptInvite(adminA, _id);
  });

  it("needs a company, and never connects the demo company", async () => {
    const own = await invite(homeless.phoneNumber);
    await expect(service.acceptInvite(homeless, own._id)).rejects.toMatchObject({code: "COMPANY_REQUIRED"});
    companies.get(dealerA).isDemo = true;
    const {_id} = await invite(adminA.phoneNumber);
    await expect(service.acceptInvite(adminA, _id)).rejects.toMatchObject({code: "DEMO_COMPANY"});
  });

  it("connects a dealer once although two of its numbers were invited", async () => {
    const first = await invite(adminA.phoneNumber);
    const second = await invite(workerA.phoneNumber);
    expect(await service.listInvites(adminA)).toHaveLength(1);
    await service.acceptInvite(adminA, first._id);
    expect(await service.listInvites(adminA)).toMatchObject([{status: "awaiting_approval"}]);
    await expect(service.acceptInvite(adminA, second._id)).rejects.toMatchObject({code: "ALREADY_CONNECTED"});
  });

  it("withdraws an acceptance and rejects a request", async () => {
    const {_id} = await invite(adminA.phoneNumber);
    await service.acceptInvite(adminA, _id);
    expect(await service.listDealers(await catalogs())).toMatchObject([{status: "awaiting_approval", companyName: "Ay Perde"}]);
    await service.withdrawAcceptance(adminA, _id);
    expect((await service.listDealers(await catalogs()))[0]).not.toHaveProperty("companyName");
    await service.acceptInvite(adminA, _id);
    await service.rejectDealer(await catalog(), _id);
    expect(await service.listDealers(await catalogs())).toEqual([]);
    expect(await service.listInvites(adminA)).toEqual([]);
  });

  describe("same-named vendor in the dealer", () => {
    let existingId: ObjectId;
    beforeEach(async () => {
      await addTul();
      existingId = new ObjectId();
      vendors.in(dealerA).push({_id: existingId, name: "ÖRNEK KUMAŞ", sourceVendorId: "panel-copy"});
      const base = {vendorId: existingId, currency: "TRY", vendorName: "ÖRNEK KUMAŞ"};
      products.in(dealerA).push(
        {...base, _id: new ObjectId(), name: "tül", code: "t1", price: 5, salePrice: 9, sourceProductId: "panel-1"},
        {...base, _id: new ObjectId(), name: "Eski", price: 6, sourceProductId: "panel-2"}
      );
    });

    it("requires a choice", async () => {
      const {_id} = await invite(adminA.phoneNumber);
      expect((await service.listInvites(adminA))[0]!.hasSameNameVendor).toBe(true);
      await expect(service.acceptInvite(adminA, _id)).rejects.toMatchObject({statusCode: 409, code: "SAME_NAME_VENDOR"});
    });

    it("merges: links the matching product, keeps the rest", async () => {
      await connect(adminA, plusTwo, "merge");
      expect(vendors.in(dealerA)).toHaveLength(1);
      expect(products.in(dealerA)).toHaveLength(2);
      expect(products.in(dealerA)[0]).toMatchObject({name: "Tül", price: 12, salePrice: 9});
      expect(products.in(dealerA)[1]).toMatchObject({name: "Eski", price: 6});
      expect(products.in(dealerA)[1]).not.toHaveProperty("sourceProductId");
    });

    it("keeps separate: the old record does not change", async () => {
      const before = JSON.stringify([vendors.in(dealerA)[0], products.in(dealerA).slice(0, 2)]);
      await connect(adminA, none, "separate");
      expect(JSON.stringify([vendors.in(dealerA)[0], products.in(dealerA).slice(0, 2)])).toBe(before);
      expect(vendors.in(dealerA)[1].name).toBe("Örnek Kumaş (bağlı)");
    });
  });

  it("does not take over a product the dealer added later", async () => {
    await addTul();
    await connect(adminA);
    const copy = vendors.in(dealerA)[0];
    products.in(dealerA).push({_id: new ObjectId(), vendorId: copy._id, name: "Stor", code: "S1", price: 3, currency: "TRY"});
    await service.addProducts(await catalog(), [{name: "Stor", code: "S1", price: 50, currency: "TRY"}]);
    await settled();
    expect(pricesIn(dealerA).sort((a, b) => a - b)).toEqual([3, 10, 50]);
  });

  it("ends from either side: prices stay, later changes do not arrive, reconnecting reuses the record", async () => {
    await addTul();
    await connect(adminA, plusTwo);
    const copyId = String(vendors.in(dealerA)[0]._id);
    await expect(service.endByDealer(workerA, copyId)).rejects.toMatchObject({statusCode: 403});
    await service.endByDealer(adminA, copyId);
    await service.addProducts(await catalog(), [{name: "Stor", price: 50, currency: "TRY"}]);
    await settled();
    expect(vendors.in(dealerA)[0].supplierLink).toBe("ended");
    expect(pricesIn(dealerA)).toEqual([12]);
    expect(await service.listDealers(await catalogs())).toMatchObject([{status: "ended"}]);

    const linkId = await connect(adminA);
    expect(vendors.in(dealerA)).toHaveLength(1);
    expect(pricesIn(dealerA)).toEqual([10, 50]);
    expect(await service.listDealers(await catalogs())).toMatchObject([{_id: linkId, status: "active"}]);
    await service.endBySupplier(await catalog(), linkId);
    expect(vendors.in(dealerA)[0].supplierLink).toBe("ended");
  });

  it("updates the other dealers when one fails, retries it and reports the failure", async () => {
    const linkA = await connect(adminA);
    await connect(adminB);
    failingCompany = dealerA;
    await addTul();
    await settled();
    expect(pricesIn(dealerB)).toEqual([10]);
    const failed = async () => (await service.listDealers(await catalogs())).find((r) => r._id === linkA)!.syncFailed;
    expect(await failed()).toBe(true);
    failingCompany = null;
    await service.retrySync(await catalog(), linkA);
    await settled();
    expect(await failed()).toBe(false);
    expect(pricesIn(dealerA)).toEqual([10]);
  });

  it("ends the connection of a deleted dealer without touching its database again", async () => {
    await connect(adminA);
    await connect(adminB);
    await service.handleCompanyDeletion(dealerA);
    companies.delete(dealerA);
    vendors.data.delete(dealerA);
    await addTul();
    await settled();
    expect(vendors.data.has(dealerA)).toBe(false);
    expect(pricesIn(dealerB)).toEqual([10]);
    expect((await service.listDealers(await catalogs())).map((r) => r.status).sort()).toEqual(["active", "ended"]);
  });

  it("closes everything when the company stops being a supplier, and keeps the catalog", async () => {
    await addTul();
    await connect(adminA);
    await invite(adminB.phoneNumber);
    expect(await service.countActiveDealers(supplierId)).toBe(1);
    await service.setSupplier(supplierId, false);
    await expect(catalog()).rejects.toMatchObject({statusCode: 403});
    expect(await service.listInvites(adminB)).toEqual([]);
    expect(vendors.in(dealerA)[0].supplierLink).toBe("ended");
    await service.setSupplier(supplierId, true);
    await settled();
    expect((await service.getCatalog(await catalog(), await catalogs())).products).toHaveLength(1);
    expect(await service.countActiveDealers(supplierId)).toBe(0);
    expect(vendors.in(supplierId)).toHaveLength(1);
  });

  it("keeps the chosen view until the company stops being a supplier", async () => {
    expect(companies.get(supplierId).catalogOnly).toBeUndefined();
    await service.setSupplier(supplierId, true, true);
    await service.setSupplier(supplierId, true);
    expect(companies.get(supplierId).catalogOnly).toBe(true);
    await service.setSupplier(supplierId, false);
    expect(companies.get(supplierId).catalogOnly).toBeUndefined();
  });

  it("does not reach another supplier's products and connections", async () => {
    const {_id} = await invite(adminA.phoneNumber);
    await addTul();
    const productId = String(products.in()[0]._id);
    await service.setSupplier(dealerB, true);
    const other = (await service.requireCatalogs(adminB))[0]!;
    await expect(service.approveDealer([other], _id)).rejects.toMatchObject({statusCode: 404});
    await expect(service.updateRule(other, _id, none)).rejects.toMatchObject({statusCode: 404});
    await expect(service.deleteProduct(other, productId)).rejects.toMatchObject({statusCode: 404});
    expect(products.in()).toHaveLength(1);
  });

  describe("multiple catalogs", () => {
    const addCatalog = async (name: string) => {
      const {_id} = await service.createCatalog(seller, name);
      const vendor = service.pickCatalog(await catalogs(), _id);
      await service.addProducts(vendor, [{name: `${name} Tül`, price: 20, currency: "TRY"}]);
      return vendor;
    };
    const inviteTo = async (admin: any, ...items: {vendor: any; rule: PriceRule}[]) =>
      service.inviteDealer({phone: admin.phoneNumber, label: "Perdeci", catalogs: items});
    const rowsOf = async () => (await service.listDealers(await catalogs())).map((r) => [r.catalogName, r.status]);

    it("opens another catalog with its own copy and rejects a taken name", async () => {
      await addTul();
      await addCatalog("İkinci Katalog");
      await settled();
      expect((await catalogs()).map((v) => v.name)).toEqual(["Örnek Kumaş", "İkinci Katalog"]);
      expect(vendors.in(supplierId).map((v) => [v.name, v.supplierLink])).toEqual([["Örnek Kumaş", "own"], ["İkinci Katalog", "own"]]);
      expect(pricesIn(supplierId)).toEqual([10, 20]);
      await expect(service.createCatalog(seller, " İKİNCİ katalog ")).rejects.toMatchObject({code: "CATALOG_NAME_TAKEN"});
      await expect(service.updateInfo(await catalog(), {name: "İKİNCİ KATALOG"}, await catalogs())).rejects.toMatchObject({code: "CATALOG_NAME_TAKEN"});
      await expect(service.createCatalog(adminA, "X Kumaş")).rejects.toMatchObject({statusCode: 403});
    });

    it("finds the catalog of a product and a link, but never another supplier's", async () => {
      await addTul();
      const second = await addCatalog("İkinci Katalog");
      await service.setSupplier(dealerB, true);
      const others = await service.requireCatalogs(adminB);
      const productId = String(products.in().find((p) => p.name === "İkinci Katalog Tül")._id);
      expect((await service.catalogOfProduct(await catalogs(), productId)).name).toBe("İkinci Katalog");
      expect(await service.findCatalogProductId(seller, productId)).toBe(productId);
      await expect(service.catalogOfProduct(others, productId)).rejects.toMatchObject({statusCode: 404});
      const {_id} = await inviteTo(adminA, {vendor: second, rule: none});
      expect((await service.catalogOfLink(await catalogs(), _id)).name).toBe("İkinci Katalog");
      await expect(service.catalogOfLink(others, _id)).rejects.toMatchObject({statusCode: 404});
      expect(() => service.pickCatalog(others, String(second._id))).toThrow();
    });

    it("invites to several catalogs at once and approves the dealer once, each with its own rule", async () => {
      await addTul();
      const second = await addCatalog("İkinci Katalog");
      await inviteTo(adminA, {vendor: await catalog(), rule: none}, {vendor: second, rule: plusTwo});
      const invites = await service.listInvites(adminA);
      expect(invites.map((i) => i.supplierName)).toEqual(["Örnek Kumaş", "İkinci Katalog"]);
      for (const {_id} of invites) expect(await service.acceptInvite(adminA, _id)).toEqual({connected: false});

      const rows = await service.listDealers(await catalogs());
      expect(new Set(rows.map((r) => r.dealerId)).size).toBe(1);
      await service.approveDealer(await catalogs(), rows[0]!._id, [{vendor: await catalog(), rule: none}, {vendor: second, rule: plusTwo}]);
      await settled();
      expect(await rowsOf()).toEqual([["Örnek Kumaş", "active"], ["İkinci Katalog", "active"]]);
      expect(pricesIn(dealerA).sort()).toEqual([10, 22]);
      expect(await service.countActiveDealers(supplierId)).toBe(1);
    });

    it("opens only the catalogs chosen while approving", async () => {
      await addTul();
      const second = await addCatalog("İkinci Katalog");
      const third = await addCatalog("Üçüncü Katalog");
      const fourth = await addCatalog("Dördüncü Katalog");
      await inviteTo(adminA, {vendor: await catalog(), rule: none}, {vendor: second, rule: none}, {vendor: third, rule: none});
      const invites = await service.listInvites(adminA);
      for (const {_id} of invites.slice(0, 2)) await service.acceptInvite(adminA, _id);
      const [row] = await service.listDealers(await catalogs());

      await service.approveDealer(await catalogs(), row!._id, [{vendor: second, rule: plusTwo}, {vendor: fourth, rule: none}]);
      await settled();
      expect(await rowsOf()).toEqual([["İkinci Katalog", "active"], ["Dördüncü Katalog", "pending"]]);
      expect(pricesIn(dealerA)).toEqual([22]);
      // Seçilmeyen katalog: kabul reddedildi, açık davet iptal oldu; perdeci artık bağlanamaz
      await expect(service.acceptInvite(adminA, invites[2]!._id)).rejects.toMatchObject({code: "INVITE_NOT_PENDING"});
      expect((await service.listInvites(adminA)).map((i) => i.supplierName)).toEqual(["Dördüncü Katalog"]);
    });

    it("changes later which catalogs a connected dealer sees", async () => {
      await addTul();
      const second = await addCatalog("İkinci Katalog");
      const third = await addCatalog("Üçüncü Katalog");
      await inviteTo(adminA, {vendor: await catalog(), rule: none}, {vendor: second, rule: none});
      for (const {_id} of await service.listInvites(adminA)) await service.acceptInvite(adminA, _id);
      const [row] = await service.listDealers(await catalogs());
      await service.approveDealer(await catalogs(), row!._id, [{vendor: await catalog(), rule: none}, {vendor: second, rule: none}]);
      await settled();

      await service.setDealerCatalogs(await catalogs(), row!._id, [{vendor: second, rule: plusTwo}, {vendor: third, rule: none}]);
      await settled();
      expect(await rowsOf()).toEqual([["Örnek Kumaş", "ended"], ["İkinci Katalog", "active"], ["Üçüncü Katalog", "pending"]]);
      expect(vendors.in(dealerA).map((v) => [v.name, v.supplierLink])).toEqual([["Örnek Kumaş", "ended"], ["İkinci Katalog", "active"]]);
      expect(pricesIn(dealerA).sort()).toEqual([10, 22]);

      // Kapatılan katalog aynı (bitmiş) satırdan yeniden açılabilir, perdeci onaysız bağlanır
      await service.setDealerCatalogs(await catalogs(), row!._id, [{vendor: await catalog(), rule: none}, {vendor: second, rule: plusTwo}]);
      expect((await service.listInvites(adminA)).map((i) => i.supplierName)).toEqual(["Örnek Kumaş"]);
      expect(await service.acceptInvite(adminA, (await service.listInvites(adminA))[0]!._id)).toEqual({connected: true});
      expect(await rowsOf()).toEqual([["Örnek Kumaş", "active"], ["İkinci Katalog", "active"]]);
    });

    it("approves only the tapped catalog when an older app sends no choice", async () => {
      const second = await addCatalog("İkinci Katalog");
      await inviteTo(adminA, {vendor: await catalog(), rule: none}, {vendor: second, rule: none});
      for (const {_id} of await service.listInvites(adminA)) await service.acceptInvite(adminA, _id);
      const [row] = await service.listDealers(await catalogs());
      await service.approveDealer(await catalogs(), row!._id);
      expect(await rowsOf()).toEqual([["Örnek Kumaş", "active"], ["İkinci Katalog", "awaiting_approval"]]);
    });

    it("changes nothing when a chosen rule is too low or the acceptance was withdrawn", async () => {
      await addTul();
      const second = await addCatalog("İkinci Katalog");
      await inviteTo(adminA, {vendor: await catalog(), rule: none}, {vendor: second, rule: none});
      for (const {_id} of await service.listInvites(adminA)) await service.acceptInvite(adminA, _id);
      const [row] = await service.listDealers(await catalogs());
      const tooLow: PriceRule = {type: "amount", direction: "discount", amounts: {TRY: 25}};
      await expect(service.approveDealer(await catalogs(), row!._id, [{vendor: second, rule: tooLow}])).rejects.toMatchObject({code: "RULE_PRICE_TOO_LOW"});
      expect(await rowsOf()).toEqual([["Örnek Kumaş", "awaiting_approval"], ["İkinci Katalog", "awaiting_approval"]]);
      await service.withdrawAcceptance(adminA, row!._id);
      await expect(service.approveDealer(await catalogs(), row!._id, [{vendor: second, rule: none}])).rejects.toMatchObject({code: "INVITE_NOT_PENDING"});
      expect(await rowsOf()).toEqual([["Örnek Kumaş", "pending"], ["İkinci Katalog", "awaiting_approval"]]);
    });

    it("rejects every waiting catalog of the dealer at once", async () => {
      const second = await addCatalog("İkinci Katalog");
      await inviteTo(adminA, {vendor: await catalog(), rule: none}, {vendor: second, rule: none});
      for (const {_id} of await service.listInvites(adminA)) await service.acceptInvite(adminA, _id);
      const [row] = await service.listDealers(await catalogs());
      await service.rejectDealer(await catalog(), row!._id);
      expect(await rowsOf()).toEqual([]);
    });

    it("connects a new catalog without a second approval only for a connected dealer", async () => {
      await connect(adminA);
      const second = await addCatalog("İkinci Katalog");
      const {_id} = await inviteTo(adminA, {vendor: second, rule: none});
      expect(vendors.in(dealerA).some((v) => v.name === "İkinci Katalog")).toBe(false);
      expect(await service.acceptInvite(adminA, _id)).toEqual({connected: true});
      await settled();
      expect(vendors.in(dealerA).some((v) => v.name === "İkinci Katalog" && v.supplierLink === "active")).toBe(true);

      const other = await inviteTo(adminB, {vendor: second, rule: none});
      expect(await service.acceptInvite(adminB, other._id)).toEqual({connected: false});
      expect(vendors.in(dealerB)).toEqual([]);
    });

    it("creates no invite when one of the catalogs is already open or its rule is too low", async () => {
      await addTul();
      const second = await addCatalog("İkinci Katalog");
      await invite(adminA.phoneNumber);
      const count = links.rows.length;
      await expect(inviteTo(adminA, {vendor: second, rule: none}, {vendor: await catalog(), rule: none})).rejects.toMatchObject({code: "ALREADY_INVITED"});
      const tooLow: PriceRule = {type: "amount", direction: "discount", amounts: {TRY: 15}};
      await expect(inviteTo(adminB, {vendor: second, rule: tooLow}, {vendor: await catalog(), rule: tooLow})).rejects.toMatchObject({code: "RULE_PRICE_TOO_LOW"});
      expect(links.rows).toHaveLength(count);
    });

    it("deletes a catalog, keeps the dealer's products at their last price, and never deletes the last one", async () => {
      await addTul();
      const second = await addCatalog("İkinci Katalog");
      const {_id} = await inviteTo(adminA, {vendor: second, rule: plusTwo});
      await service.acceptInvite(adminA, _id);
      await service.approveDealer(await catalogs(), _id);
      await inviteTo(adminB, {vendor: second, rule: none});
      await settled();

      await service.deleteCatalog(seller, String(second._id));
      expect((await catalogs()).map((v) => v.name)).toEqual(["Örnek Kumaş"]);
      expect(vendors.in(dealerA)[0]).toMatchObject({name: "İkinci Katalog", supplierLink: "ended"});
      expect(pricesIn(dealerA)).toEqual([22]);
      expect(await service.listInvites(adminB)).toEqual([]);
      expect(vendors.in(supplierId).map((v) => v.name)).toEqual(["Örnek Kumaş"]);
      expect(pricesIn(supplierId)).toEqual([10]);
      expect(products.in()).toHaveLength(1);
      await expect(service.deleteCatalog(seller, String((await catalog())._id))).rejects.toMatchObject({code: "LAST_CATALOG"});
    });

    it("closes every catalog when supplier is turned off and reopens them all", async () => {
      await addCatalog("İkinci Katalog");
      await settled();
      await service.setSupplier(supplierId, false);
      expect(links.rows.filter((l) => l.status === "active")).toEqual([]);
      await service.setSupplier(supplierId, true);
      await settled();
      expect(vendors.in(supplierId).map((v) => v.supplierLink)).toEqual(["own", "own"]);
    });
  });

  describe("dealer applications", () => {
    const apply = (dealer = adminA, sameName?: "merge" | "separate", phone = seller.phoneNumber) => service.applyToSupplier(dealer, {phone, sameName});
    const approve = async (id: string, rule: PriceRule = none) => {
      await service.approveApplication(await catalogs(), id, [{vendor: await catalog(), rule}]);
      await settled();
    };
    const statuses = async (dealer = adminA) => (await service.listMyApplications(dealer)).map((a) => a.status);

    it("answers the same whether or not the number belongs to a supplier", async () => {
      const real = await apply();
      const unknown = await apply(adminA, undefined, "0532 000 00 99");
      const dealer = await apply(adminA, undefined, adminB.phoneNumber);
      for (const other of [unknown, dealer]) expect({...other, _id: "", phone: "", createdAt: 0}).toEqual({...real, _id: "", phone: "", createdAt: 0} as any);
      expect(await statuses()).toEqual(["pending", "pending", "pending"]);
      expect(await service.listApplications(await catalogs())).toEqual([{_id: real._id, companyName: "Ay Perde", phone: adminA.phoneNumber, links: []}]);
    });

    it("connects with the chosen rule, without a dealer answer", async () => {
      await addTul();
      const {_id} = await apply();
      expect(vendors.in(dealerA)).toEqual([]);
      await approve(_id, plusTwo);
      expect(pricesIn(dealerA)).toEqual([12]);
      expect(await statuses()).toEqual(["approved"]);
      expect(await service.listApplications(await catalogs())).toEqual([]);
      expect((await service.listDealers(await catalogs())).map((r) => [r.label, r.companyName, r.status])).toEqual([["Ay Perde", "Ay Perde", "active"]]);
      await expect(approve(_id)).rejects.toMatchObject({code: "APPLICATION_NOT_PENDING"});
    });

    it("cancels only an own, still pending application and lets the dealer apply again", async () => {
      const {_id} = await apply();
      await expect(apply()).rejects.toMatchObject({code: "ALREADY_APPLIED"});
      await expect(service.cancelApplication(adminB, _id)).rejects.toMatchObject({statusCode: 404});
      await service.cancelApplication(adminA, _id);
      expect(await statuses()).toEqual([]);
      expect(await service.listApplications(await catalogs())).toEqual([]);
      await expect(approve(_id)).rejects.toMatchObject({code: "APPLICATION_NOT_PENDING"});
      expect(vendors.in(dealerA)).toEqual([]);
      const again = await apply();
      await approve(again._id);
      await expect(service.cancelApplication(adminA, again._id)).rejects.toMatchObject({code: "APPLICATION_NOT_PENDING"});
    });

    it("shows the rejection to the dealer", async () => {
      const {_id} = await apply();
      await service.rejectApplication(await catalogs(), _id);
      expect(await statuses()).toEqual(["rejected"]);
      expect(vendors.in(dealerA)).toEqual([]);
      applications.rows[0].updatedAt._seconds -= 31 * 24 * 60 * 60;
      expect(await statuses()).toEqual([]);
      await apply();
      expect(await statuses()).toEqual(["pending"]);
    });

    it("uses the invite that is already open, even one the dealer rejected before", async () => {
      await addTul();
      const invited = await invite(adminA.phoneNumber);
      await service.rejectInvite(adminA, invited._id);
      const {_id} = await apply();
      expect((await service.listApplications(await catalogs()))[0]!.links).toEqual([{catalogId: invited.catalogId, status: "pending", rejected: true, rule: none}]);
      await approve(_id, plusTwo);
      expect((await service.listDealers(await catalogs())).map((r) => [r._id, r.status])).toEqual([[invited._id, "active"]]);
      expect(pricesIn(dealerA)).toEqual([12]);
    });

    it("counts as answered when the supplier answers the dealer's accepted invite", async () => {
      await apply();
      await connect(adminA);
      expect(await statuses()).toEqual(["approved"]);
      await apply(adminB);
      const {_id} = await invite(adminB.phoneNumber);
      await service.acceptInvite(adminB, _id);
      await service.rejectDealer(await catalog(), _id);
      expect(await statuses(adminB)).toEqual(["rejected"]);
    });

    it("opens only the chosen catalogs and changes nothing when a rule is too low", async () => {
      await addTul();
      const second = (await service.createCatalog(seller, "İkinci Katalog"))._id;
      const {_id} = await apply();
      const tooLow: PriceRule = {type: "amount", direction: "discount", amounts: {TRY: 10}};
      await expect(approve(_id, tooLow)).rejects.toMatchObject({code: "RULE_PRICE_TOO_LOW"});
      expect(await statuses()).toEqual(["pending"]);
      await approve(_id);
      expect(vendors.in(dealerA).map((v) => v.name)).toEqual(["Örnek Kumaş"]);
      expect(links.rows.some((l) => l.vendorId === second && !l.own)).toBe(false);
    });

    it("merges with the same named record only when the dealer asked for it", async () => {
      await addTul();
      for (const id of [dealerA, dealerB]) vendors.in(id).push({_id: new ObjectId(), name: "Örnek Kumaş"});
      await approve((await apply(adminA, "merge"))._id);
      await approve((await apply(adminB))._id);
      expect(vendors.in(dealerA).map((v) => v.name)).toEqual(["Örnek Kumaş"]);
      expect(vendors.in(dealerB).map((v) => v.name)).toEqual(["Örnek Kumaş", "Örnek Kumaş (bağlı)"]);
    });

    it("needs a company admin, and refuses the own company and the demo company", async () => {
      await expect(apply(workerA)).rejects.toMatchObject({code: "ADMIN_ONLY"});
      await expect(apply(homeless)).rejects.toMatchObject({code: "COMPANY_REQUIRED"});
      await expect(apply(seller)).rejects.toMatchObject({code: "OWN_COMPANY"});
      companies.get(dealerA).isDemo = true;
      await expect(apply()).rejects.toMatchObject({code: "DEMO_COMPANY"});
    });

    it("hides applications from other suppliers and drops those of a deleted dealer", async () => {
      const {_id} = await apply();
      await service.setSupplier(dealerB, true);
      companies.get(dealerB).creatorUserId = adminB._id;
      const others = await service.requireCatalogs(adminB);
      expect(await service.listApplications(others)).toEqual([]);
      await expect(service.rejectApplication(others, _id)).rejects.toMatchObject({code: "APPLICATION_NOT_PENDING"});
      await service.handleCompanyDeletion(dealerA);
      expect(await service.listApplications(await catalogs())).toEqual([]);
    });
  });
});

describe("helpers", () => {
  it("finds a free vendor name", () => {
    expect(freeVendorName("Örnek", [])).toBe("Örnek");
    expect(freeVendorName("Örnek", ["ÖRNEK"])).toBe("Örnek (bağlı)");
    expect(freeVendorName("Örnek", ["örnek", "Örnek (bağlı)"])).toBe("Örnek (bağlı 2)");
  });

  it("builds separate uniqueness keys", () => {
    expect(phoneKey("v", "+90")).toBe("v:+90");
    expect(dealerKey("v", "c")).toBe("v:c");
  });
});

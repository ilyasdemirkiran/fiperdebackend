import {type Collection, ObjectId} from "mongodb";
import {Timestamp} from "firebase-admin/firestore";
import {getSupplierLinksCollection} from "@/repositories/collections/core.collections";
import type {SupplierLink, SupplierLinkStatus} from "@/types/supplier/supplier_link";

export type StoredSupplierLink = SupplierLink & {_id: ObjectId};

export const OPEN_LINK_STATUSES: SupplierLinkStatus[] = ["pending", "awaiting_approval", "active"];

/** Aynı numaraya ikinci açık davet olmasın */
export const phoneKey = (vendorId: string, phone: string) => `${vendorId}:${phone}`;
/** Bir perdeci aynı tedarikçiye aynı anda bir kez bağlansın */
export const dealerKey = (vendorId: string, companyId: string) => `${vendorId}:${companyId}`;

export const isDuplicateKeyError = (error: unknown): boolean => (error as {code?: number})?.code === 11000;

export class SupplierLinkRepository {
  private getCollection(): Collection<SupplierLink> {
    return getSupplierLinksCollection();
  }

  async ensureIndexes(): Promise<void> {
    const links = this.getCollection();
    await Promise.all([
      links.createIndex({openPhoneKey: 1}, {unique: true, sparse: true}),
      links.createIndex({openDealerKey: 1}, {unique: true, sparse: true}),
      links.createIndex({vendorId: 1, status: 1}),
      links.createIndex({invitedPhone: 1, status: 1}),
      links.createIndex({dealerCompanyId: 1, status: 1}),
    ]);
  }

  async create(link: SupplierLink): Promise<StoredSupplierLink> {
    const {insertedId} = await this.getCollection().insertOne({...link});
    return {...link, _id: insertedId};
  }

  async findById(id: string): Promise<StoredSupplierLink | null> {
    return await this.getCollection().findOne({_id: new ObjectId(id)});
  }

  async findByVendorId(vendorId: string, statuses: SupplierLinkStatus[]): Promise<StoredSupplierLink[]> {
    return await this.getCollection().find({vendorId, status: {$in: statuses}}).sort({_id: 1}).toArray();
  }

  /** Numaraya gelmiş, reddedilmemiş davetler */
  async findPendingByPhones(phones: string[]): Promise<StoredSupplierLink[]> {
    return await this.getCollection()
      .find({invitedPhone: {$in: phones}, status: "pending", dealerRejectedAt: {$exists: false}})
      .sort({_id: 1})
      .toArray();
  }

  async findByDealer(companyId: string, statuses: SupplierLinkStatus[]): Promise<StoredSupplierLink[]> {
    return await this.getCollection().find({dealerCompanyId: companyId, status: {$in: statuses}}).sort({_id: 1}).toArray();
  }

  async findUnsynced(): Promise<StoredSupplierLink[]> {
    return await this.getCollection().find({status: "active", syncStatus: "pending"}).toArray();
  }

  /**
   * Durumu yalnızca bağlantı hâlâ `from` durumundaysa değiştirir: aynı anda gelen kabul, iptal ve onaydan yalnızca
   * ilki `true` alır. Kapanan bağlantının tekillik anahtarları silinir.
   */
  async changeStatus(
    id: ObjectId,
    from: SupplierLinkStatus,
    to: SupplierLinkStatus,
    set: Partial<SupplierLink> = {},
    unset: (keyof SupplierLink)[] = []
  ): Promise<boolean> {
    const closing: (keyof SupplierLink)[] = OPEN_LINK_STATUSES.includes(to) ? [] : ["openPhoneKey", "openDealerKey"];
    const removed = [...unset, ...closing];
    const result = await this.getCollection().updateOne(
      {_id: id, status: from, ...(from === "pending" && to === "awaiting_approval" && {dealerRejectedAt: {$exists: false}})},
      {
        $set: {...set, status: to, updatedAt: Timestamp.now()},
        ...(removed.length > 0 && {$unset: Object.fromEntries(removed.map((field) => [field, ""]))}),
      } as any
    );
    return result.modifiedCount > 0;
  }

  /** Perdecinin reddi: durum `pending` kalır, tedarikçi "Reddedildi" görür */
  async markRejectedByDealer(id: ObjectId): Promise<boolean> {
    const result = await this.getCollection().updateOne(
      {_id: id, status: "pending", dealerRejectedAt: {$exists: false}},
      {$set: {dealerRejectedAt: Timestamp.now()}}
    );
    return result.modifiedCount > 0;
  }

  async setRule(id: ObjectId, rule: SupplierLink["rule"]): Promise<boolean> {
    const result = await this.getCollection().updateOne(
      {_id: id, status: {$in: OPEN_LINK_STATUSES}},
      {$set: {rule, updatedAt: Timestamp.now()}}
    );
    return result.matchedCount > 0;
  }

  /** Bağlı perdecileri (ya da tek bağlantıyı) yeniden aktarılacak diye işaretler ve döner */
  async requestSync(filter: {vendorId: string} | {_id: ObjectId}): Promise<StoredSupplierLink[]> {
    const query = {...filter, status: "active" as const};
    await this.getCollection().updateMany(query, {$inc: {syncRev: 1}, $set: {syncStatus: "pending"}});
    return await this.getCollection().find(query).toArray();
  }

  /** Aktarım sürerken yeni değişiklik geldiyse (`syncRev` ilerlediyse) `false`: yeniden aktarılmalı */
  async finishSync(id: ObjectId, syncRev: number, syncStatus: "ok" | "failed"): Promise<boolean> {
    const result = await this.getCollection().updateOne(
      {_id: id, syncRev},
      {$set: {syncStatus}, ...(syncStatus === "ok" && {$unset: {merge: ""}})} as any
    );
    return result.matchedCount > 0;
  }
}

import {type Collection, ObjectId} from "mongodb";
import {Timestamp} from "firebase-admin/firestore";
import {getSupplierApplicationsCollection} from "@/repositories/collections/core.collections";
import type {SupplierApplication, SupplierApplicationStatus} from "@/types/supplier/supplier_application";

export type StoredSupplierApplication = SupplierApplication & {_id: ObjectId};

/** Bir firma aynı numaraya aynı anda bir kez başvurur */
export const applicationKey = (dealerCompanyId: string, supplierPhone: string) => `${dealerCompanyId}:${supplierPhone}`;

export class SupplierApplicationRepository {
  private getCollection(): Collection<SupplierApplication> {
    return getSupplierApplicationsCollection();
  }

  async ensureIndexes(): Promise<void> {
    const applications = this.getCollection();
    await Promise.all([
      applications.createIndex({openKey: 1}, {unique: true, sparse: true}),
      applications.createIndex({supplierPhone: 1, status: 1}),
      applications.createIndex({dealerCompanyId: 1}),
    ]);
  }

  async create(application: SupplierApplication): Promise<StoredSupplierApplication> {
    const {insertedId} = await this.getCollection().insertOne({...application});
    return {...application, _id: insertedId};
  }

  async findById(id: string): Promise<StoredSupplierApplication | null> {
    return ObjectId.isValid(id) ? await this.getCollection().findOne({_id: new ObjectId(id)}) : null;
  }

  async findPendingBySupplierPhone(supplierPhone: string): Promise<StoredSupplierApplication[]> {
    return await this.getCollection().find({supplierPhone, status: "pending"}).sort({_id: 1}).toArray();
  }

  /** En yenisi başta */
  async findByDealer(dealerCompanyId: string): Promise<StoredSupplierApplication[]> {
    return await this.getCollection().find({dealerCompanyId}).sort({_id: -1}).toArray();
  }

  /** Yalnızca hâlâ bekleyen başvuruyu kapatır: aynı anda gelen iptal ve yanıttan ilki `true` alır */
  async close(id: ObjectId, status: Exclude<SupplierApplicationStatus, "pending">): Promise<boolean> {
    const result = await this.getCollection().updateOne(
      {_id: id, status: "pending"},
      {$set: {status, updatedAt: Timestamp.now()}, $unset: {openKey: ""}}
    );
    return result.modifiedCount > 0;
  }
}

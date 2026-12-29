import {Collection, ObjectId} from "mongodb";
import type {CompanyInvite} from "@/types/company/company_invite";
import {logger} from "@/utils/logger";
import {Timestamp} from "firebase-admin/firestore";
import {getCompanyInvitesCollection} from "@/repositories/collections/core.collections";

const OPEN_STATUSES: CompanyInvite["status"][] = ["pending", "awaiting_approval"];

export class CompanyInviteRepository {
  private getCollection(): Collection<CompanyInvite> {
    return getCompanyInvitesCollection();
  }

  async create(invite: Omit<CompanyInvite, "_id">): Promise<CompanyInvite> {
    try {
      const result = await this.getCollection().insertOne(invite as any);
      return {...invite, _id: result.insertedId} as CompanyInvite;
    } catch (error) {
      logger.error("Failed to create invite", error);
      throw error;
    }
  }

  async findById(id: string): Promise<CompanyInvite | null> {
    try {
      const doc = await this.getCollection().findOne({_id: new ObjectId(id)});
      return doc as CompanyInvite | null;
    } catch (error) {
      logger.error("Failed to find invite", error);
      throw error;
    }
  }

  /** Aynı numaraya ikinci davet gitmesin: kabul edilip onay bekleyen davet de açıktır */
  async findOpenByPhoneAndCompany(
    phone: string,
    companyId: string
  ): Promise<CompanyInvite | null> {
    try {
      const doc = await this.getCollection().findOne({
        invitedPhoneNumber: phone,
        companyId, // string
        status: {$in: OPEN_STATUSES},
      } as any);
      return doc as CompanyInvite | null;
    } catch (error) {
      logger.error("Failed to find open invite", error);
      throw error;
    }
  }

  /**
   * Durumu yalnızca davet hâlâ `from` durumundaysa değiştirir. Aynı anda gelen onay, ret ve vazgeçme
   * isteklerinden yalnızca ilki `true` alır.
   */
  async changeStatus(
    id: string,
    from: CompanyInvite["status"],
    to: CompanyInvite["status"],
    set: Pick<Partial<CompanyInvite>, "joinUserId" | "joinRequestedAt"> = {},
  ): Promise<boolean> {
    try {
      const result = await this.getCollection().updateOne(
        {_id: new ObjectId(id), status: from} as any,
        {$set: {...set, status: to, updatedAt: Timestamp.now()}},
      );
      return result.modifiedCount > 0;
    } catch (error) {
      logger.error("Failed to update invite status", error);
      throw error;
    }
  }

  async findJoinRequestByUserId(userId: string): Promise<CompanyInvite | null> {
    try {
      const doc = await this.getCollection().findOne(
        {joinUserId: userId, status: "awaiting_approval"} as any,
        {sort: {_id: -1}},
      );
      return doc as CompanyInvite | null;
    } catch (error) {
      logger.error("Failed to find join request by user", error);
      throw error;
    }
  }

  async findJoinRequestsByCompanyId(companyId: string): Promise<CompanyInvite[]> {
    try {
      const docs = await this.getCollection()
        .find({companyId, status: "awaiting_approval"} as any)
        .sort({_id: 1})
        .toArray();
      return docs as CompanyInvite[];
    } catch (error) {
      logger.error("Failed to find join requests by company", error);
      throw error;
    }
  }

  /**
   * Kullanıcının onay bekleyen isteklerini geri alır; davet yeniden "bekliyor" olur, sonra yine kabul edilebilir.
   * `exceptId`: yeni verilen istek, durur.
   */
  async releaseJoinRequests(userId: string, exceptId?: string): Promise<number> {
    try {
      const result = await this.getCollection().updateMany(
        {
          joinUserId: userId,
          status: "awaiting_approval",
          ...(exceptId && {_id: {$ne: new ObjectId(exceptId)}}),
        } as any,
        {$set: {status: "pending", updatedAt: Timestamp.now()}, $unset: {joinUserId: "", joinRequestedAt: ""}} as any,
      );
      return result.modifiedCount;
    } catch (error) {
      logger.error("Failed to release join requests", error);
      throw error;
    }
  }

  async delete(id: string): Promise<boolean> {
    try {
      const result = await this.getCollection().deleteOne({_id: new ObjectId(id)});
      const deleted = result.deletedCount > 0;
      if (deleted) {
        logger.info("Invite deleted", {inviteId: id});
      }
      return deleted;
    } catch (error) {
      logger.error("Failed to delete invite", error);
      throw error;
    }
  }

  /** Firma silinince bekleyen davetleri ve katılma isteklerini iptal eder: kabul edilirse kullanıcı olmayan firmaya bağlanıyordu */
  async cancelOpenByCompanyId(companyId: string): Promise<number> {
    try {
      const result = await this.getCollection().updateMany(
        {companyId, status: {$in: OPEN_STATUSES}} as any,
        {$set: {status: "cancelled", updatedAt: Timestamp.now()}},
      );
      return result.modifiedCount;
    } catch (error) {
      logger.error("Failed to cancel invites by company", error);
      throw error;
    }
  }

  async findByCompanyId(companyId: string): Promise<CompanyInvite[]> {
    try {
      const docs = await this.getCollection().find({companyId}).toArray(); // companyId is string
      return docs as CompanyInvite[];
    } catch (error) {
      logger.error("Failed to find invites by company", error);
      throw error;
    }
  }

  async findPendingByPhone(phone: string): Promise<CompanyInvite[]> {
    try {
      const docs = await this.getCollection().find({
        invitedPhoneNumber: phone,
        status: "pending",
      } as any).toArray();
      return docs as CompanyInvite[];
    } catch (error) {
      logger.error("Failed to find pending invites by phone", error);
      throw error;
    }
  }
}

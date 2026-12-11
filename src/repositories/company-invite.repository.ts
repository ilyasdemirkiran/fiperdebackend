import {Collection, ObjectId} from "mongodb";
import type {CompanyInvite} from "@/types/company/company_invite";
import {logger} from "@/utils/logger";
import {Timestamp} from "firebase-admin/firestore";
import {getCompanyInvitesCollection} from "@/repositories/collections/core.collections";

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

  async findPendingByPhoneAndCompany(
    phone: string,
    companyId: string
  ): Promise<CompanyInvite | null> {
    try {
      const doc = await this.getCollection().findOne({
        invitedPhoneNumber: phone,
        companyId, // string
        status: "pending",
      } as any);
      return doc as CompanyInvite | null;
    } catch (error) {
      logger.error("Failed to find pending invite", error);
      throw error;
    }
  }

  async updateStatus(id: string, status: CompanyInvite["status"]): Promise<void> {
    try {
      await this.getCollection().updateOne(
        {_id: new ObjectId(id)},
        {
          $set: {
            status,
            updatedAt: Timestamp.now()
          }
        }
      );
    } catch (error) {
      logger.error("Failed to update invite status", error);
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

  /** Firma silinince bekleyen davetleri iptal eder: kabul edilirse kullanıcı olmayan firmaya bağlanıyordu */
  async cancelPendingByCompanyId(companyId: string): Promise<number> {
    try {
      const result = await this.getCollection().updateMany(
        {companyId, status: "pending"} as any,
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

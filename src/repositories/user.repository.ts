import {Collection} from "mongodb";
import type {FIUser} from "@/types/user/fi_user";
import {logger} from "@/utils/logger";
import {getUsersCollection} from "@/repositories/collections/core.collections";

export class UserRepository {
  private getCollection(): Collection<FIUser> {
    return getUsersCollection();
  }

  async create(user: FIUser): Promise<FIUser> {
    try {
      await this.getCollection().insertOne(user as any);
      logger.info("User created", {userId: user._id});
      return user;
    } catch (error) {
      logger.error("Failed to create user", error);
      throw error;
    }
  }

  async findById(_id: string): Promise<FIUser | null> {
    try {
      return await this.getCollection().findOne({_id} as any);
    } catch (error) {
      logger.error("Failed to find user by ID", error);
      throw error;
    }
  }

  /** Kimlik listesine göre kullanıcılar (rol/şirket süzgeci yok; not yazarı gibi ad gösterimleri için) */
  async findByIds(ids: string[]): Promise<FIUser[]> {
    if (ids.length === 0) return [];
    try {
      return await this.getCollection().find({_id: {$in: ids}} as any).toArray();
    } catch (error) {
      logger.error("Failed to find users by IDs", error);
      throw error;
    }
  }

  async findByPhoneNumber(phoneNumber: string): Promise<FIUser | null> {
    try {
      return await this.getCollection().findOne({phoneNumber} as any);
    } catch (error) {
      logger.error("Failed to find user by phone number", error);
      throw error;
    }
  }

  /** Aynı numarayla birden fazla kayıt (eski veri) olabilir; hepsini döndürür. */
  async findAllByPhoneNumber(phoneNumber: string): Promise<FIUser[]> {
    try {
      return await this.getCollection().find({phoneNumber} as any).toArray();
    } catch (error) {
      logger.error("Failed to find users by phone number", error);
      throw error;
    }
  }

  /** Telefon numarası tekil. Eski veride çakışma varsa index oluşmaz, uyarı loglanır. */
  async ensureIndexes(): Promise<void> {
    try {
      await this.getCollection().createIndex({phoneNumber: 1}, {unique: true, name: "phoneNumber_unique"});
    } catch (error) {
      logger.error("⚠️ users.phoneNumber unique index could not be created (duplicate phone numbers?)", error);
    }
  }

  async findByCompanyId(companyId: string): Promise<FIUser[]> {
    try {
      const users = await this.getCollection().find({companyId} as any).toArray();

      return users.filter((user) => user.role !== "sudo");
    } catch (error) {
      logger.error("Failed to find users by company ID", error);
      throw error;
    }
  }

  async update(id: string, updates: Partial<FIUser>): Promise<FIUser | null> {
    try {
      const result = await this.getCollection().findOneAndUpdate(
        {_id: id} as any,
        {$set: updates},
        {returnDocument: "after"}
      );
      return result as FIUser | null;
    } catch (error) {
      logger.error("Failed to update user", error);
      throw error;
    }
  }

  /**
   * Firması olmayan kullanıcıyı firmaya bağlar. Koşul ve yazma tek işlemdir: aynı anda gelen firma kurma ve
   * davet kabul isteklerinden yalnızca ilki `true` alır.
   */
  async joinCompany(id: string, companyId: string, role: FIUser["role"]): Promise<boolean> {
    try {
      const result = await this.getCollection().updateOne(
        {_id: id, companyId: {$in: [null, ""]}} as any,
        {$set: {companyId, role}},
      );
      return result.modifiedCount > 0;
    } catch (error) {
      logger.error("Failed to attach user to company", error);
      throw error;
    }
  }

  async delete(id: string): Promise<boolean> {
    try {
      const result = await this.getCollection().deleteOne({_id: id} as any);
      logger.info("User deleted", {userId: id});
      return result.deletedCount > 0;
    } catch (error) {
      logger.error("Failed to delete user", error);
      throw error;
    }
  }
}

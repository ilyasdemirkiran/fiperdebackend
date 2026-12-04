import type {Collection} from "mongodb";
import {getUserCredentialsCollection} from "@/repositories/collections/core.collections";
import type {PasswordResetCode, UserCredentials} from "@/types/user/user_credentials";

export class UserCredentialsRepository {
  private getCollection(): Collection<UserCredentials> {
    return getUserCredentialsCollection();
  }

  async findById(userId: string): Promise<UserCredentials | null> {
    return this.getCollection().findOne({_id: userId});
  }

  async findByIds(userIds: string[]): Promise<UserCredentials[]> {
    if (userIds.length === 0) {
      return [];
    }
    return this.getCollection().find({_id: {$in: userIds}}).toArray();
  }

  /** Şifreyi yazar, tokenVersion'ı artırır (eski oturumlar düşer), varsa sıfırlama kodunu siler. */
  async setPassword(userId: string, passwordHash: string): Promise<UserCredentials> {
    const result = await this.getCollection().findOneAndUpdate(
      {_id: userId},
      {
        $set: {passwordHash, passwordUpdatedAt: new Date(), resetCode: null},
        $inc: {tokenVersion: 1},
      },
      {upsert: true, returnDocument: "after"},
    );
    return result!;
  }

  /** Kayıt yoksa tokenVersion 0 ile oluşturur. */
  async getOrCreate(userId: string, extra: Partial<UserCredentials> = {}): Promise<UserCredentials> {
    const result = await this.getCollection().findOneAndUpdate(
      {_id: userId},
      {$setOnInsert: {tokenVersion: 0}, ...(Object.keys(extra).length ? {$set: extra} : {})},
      {upsert: true, returnDocument: "after"},
    );
    return result!;
  }

  async setResetCode(userId: string, resetCode: PasswordResetCode): Promise<void> {
    await this.getCollection().updateOne(
      {_id: userId},
      {$set: {resetCode}, $setOnInsert: {tokenVersion: 0}},
      {upsert: true},
    );
  }

  async incrementResetAttempts(userId: string): Promise<void> {
    await this.getCollection().updateOne({_id: userId}, {$inc: {"resetCode.attempts": 1}});
  }

  async clearResetCode(userId: string): Promise<void> {
    await this.getCollection().updateOne({_id: userId}, {$set: {resetCode: null}});
  }

  async delete(userId: string): Promise<void> {
    await this.getCollection().deleteOne({_id: userId});
  }
}

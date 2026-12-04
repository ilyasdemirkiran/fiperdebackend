/**
 * Aynı telefon numarasıyla iki kullanıcı (Firebase döneminden kalma) varsa birini kaldırır,
 * böylece users.phoneNumber unique index'i oluşturulabilir.
 *
 * Kaldırılan kullanıcının firması SİLİNMEZ: kullanıcı firmanın userIds'inden çıkarılır,
 * kurucusuysa kuruculuk firmadaki başka bir admine (yoksa herhangi bir üyeye) devredilir.
 *
 * Kullanım (önce kuru çalıştırma, sonra --apply):
 *   bun --env-file=.env.local scripts/resolve-duplicate-phone.ts <silinecekUserId> <kalacakUserId>
 *   bun --env-file=.env.local scripts/resolve-duplicate-phone.ts <silinecekUserId> <kalacakUserId> --apply
 * Production: --env-file=.env
 */
import {closeDatabase, connectDatabase} from "@/config/database";
import {
  getCompaniesCollection,
  getCompanyInvitesCollection,
  getUserCredentialsCollection,
  getUsersCollection,
} from "@/repositories/collections/core.collections";
import {UserRepository} from "@/repositories/user.repository";
import {ObjectId} from "mongodb";

const [removeId, keepId, flag] = process.argv.slice(2);
const apply = flag === "--apply";

if (!removeId || !keepId) {
  console.error("Kullanım: bun scripts/resolve-duplicate-phone.ts <silinecekUserId> <kalacakUserId> [--apply]");
  process.exit(1);
}

await connectDatabase();

const users = getUsersCollection();
const toRemove = await users.findOne({_id: removeId} as any);
const toKeep = await users.findOne({_id: keepId} as any);

if (!toRemove || !toKeep) {
  console.error("Kullanıcı bulunamadı", {removeFound: !!toRemove, keepFound: !!toKeep});
  await closeDatabase();
  process.exit(1);
}
if (toRemove.phoneNumber !== toKeep.phoneNumber) {
  console.error("İki kullanıcının telefon numarası aynı değil, işlem yapılmadı.");
  await closeDatabase();
  process.exit(1);
}

console.log(`Kalacak:  ${toKeep._id} ${toKeep.name} ${toKeep.surname} (${toKeep.role})`);
console.log(`Silinecek: ${toRemove._id} ${toRemove.name} ${toRemove.surname} (${toRemove.role}), firma: ${toRemove.companyId ?? "-"}`);

const companies = getCompaniesCollection();
let newCreatorId: string | null = null;

if (toRemove.companyId) {
  const company = await companies.findOne({_id: new ObjectId(toRemove.companyId)});
  if (company) {
    if (company.creatorUserId === removeId) {
      const members = await users
        .find({companyId: toRemove.companyId, _id: {$ne: removeId}} as any)
        .toArray();
      newCreatorId = (members.find((m) => m.role === "admin") ?? members[0])?._id ?? null;
      console.log(`Firma "${company.name}": kurucu → ${newCreatorId ?? "(üye yok, kurucu boş kalır)"}`);
    } else {
      console.log(`Firma "${company.name}": kullanıcı yalnızca üye, userIds'ten çıkarılacak`);
    }
  }
}

if (!apply) {
  console.log("\nKuru çalıştırma: değişiklik yapılmadı. Uygulamak için sonuna --apply ekleyin.");
  await closeDatabase();
  process.exit(0);
}

if (toRemove.companyId) {
  await companies.updateOne(
    {_id: new ObjectId(toRemove.companyId)},
    {
      $pull: {userIds: removeId},
      ...(newCreatorId ? {$set: {creatorUserId: newCreatorId}} : {}),
    } as any,
  );
}

// Silinen kullanıcının gönderdiği davetler kalan kullanıcıya devredilir
await getCompanyInvitesCollection().updateMany({inviterUserId: removeId} as any, {$set: {inviterUserId: keepId}} as any);
await getUserCredentialsCollection().deleteOne({_id: removeId});
await users.deleteOne({_id: removeId} as any);

await new UserRepository().ensureIndexes();
const indexes = await users.indexes();
console.log("\nUygulandı. phoneNumber unique index:", indexes.some((i) => i.name === "phoneNumber_unique") ? "VAR" : "YOK");

await closeDatabase();
process.exit(0);

/**
 * Bekleyen davetlerdeki telefonları E.164'e çevirir ("+90506 751 25 84" → "+905067512584").
 *
 * 7ad8070'ten önce davet numarası yazıldığı gibi saklanıyordu; kayıt ve "bekleyen davetim var mı"
 * sorgusu E.164 ile arandığı için bu davetler hiç bulunmuyordu (yetim davet).
 *
 * Her bekleyen davet için:
 * - Numara zaten E.164 → dokunulmaz.
 * - Normalize edilemiyor → yalnızca raporlanır (elle bakılmalı).
 * - Aynı firmada aynı numaraya ait başka bekleyen davet var → bu kopya "cancelled" yapılır.
 * - Numaranın sahibi zaten bu firmanın üyesi → davet "cancelled" yapılır.
 * - Aksi halde numara düzeltilir; numaranın sahibi kayıtlı ve firmasızsa `invitedUserId` doldurulur.
 *
 * Kullanım (önce kuru çalıştırma, sonra --apply):
 *   bun --env-file=.env.local scripts/normalize-invite-phones.ts
 *   bun --env-file=.env.local scripts/normalize-invite-phones.ts --apply
 * Production: --env-file=.env (önce yedek al)
 */
import {closeDatabase, connectDatabase} from "@/config/database";
import {getCompanyInvitesCollection, getUsersCollection} from "@/repositories/collections/core.collections";
import {normalizePhoneNumber} from "@/types/phone_number";
import {Timestamp} from "firebase-admin/firestore";

const apply = process.argv.includes("--apply");

await connectDatabase();

const invites = getCompanyInvitesCollection();
const users = getUsersCollection();

const pending = await invites.find({status: "pending"} as any).toArray();
const counts = {checked: pending.length, alreadyOk: 0, fixed: 0, linkedUser: 0, cancelledDuplicate: 0, cancelledMember: 0, invalid: 0};

for (const invite of pending) {
  const raw = String(invite.invitedPhoneNumber ?? "");
  const phone = normalizePhoneNumber(raw);
  const label = `${invite._id} firma=${invite.companyId} "${raw}"`;

  if (phone === raw) {
    counts.alreadyOk++;
    continue;
  }
  if (!phone) {
    counts.invalid++;
    console.log(`GEÇERSİZ   ${label} — numara okunamadı, elle bakılmalı`);
    continue;
  }

  const duplicate = await invites.findOne({
    _id: {$ne: invite._id},
    companyId: invite.companyId,
    invitedPhoneNumber: phone,
    status: "pending",
  } as any);
  const owner = await users.findOne({phoneNumber: phone} as any);

  let update: Record<string, unknown>;
  if (duplicate) {
    counts.cancelledDuplicate++;
    console.log(`İPTAL      ${label} → aynı firmada ${phone} için bekleyen davet var (${duplicate._id})`);
    update = {status: "cancelled"};
  } else if (owner?.companyId === invite.companyId) {
    counts.cancelledMember++;
    console.log(`İPTAL      ${label} → ${phone} zaten bu firmanın üyesi`);
    update = {status: "cancelled"};
  } else {
    counts.fixed++;
    update = {invitedPhoneNumber: phone};
    let note = "";
    if (owner && !owner.companyId && !invite.invitedUserId) {
      counts.linkedUser++;
      update.invitedUserId = owner._id;
      note = ` (kayıtlı firmasız kullanıcı ${owner._id} bağlandı)`;
    } else if (owner?.companyId) {
      note = " (numara başka bir firmada üye; davet bekler)";
    }
    console.log(`DÜZELT     ${label} → ${phone}${note}`);
  }

  if (apply) {
    await invites.updateOne({_id: invite._id} as any, {$set: {...update, updatedAt: Timestamp.now()}});
  }
}

console.log("\nÖzet:", counts);
console.log(apply ? "Değişiklikler uygulandı." : "Kuru çalıştırma: hiçbir şey değişmedi. Uygulamak için --apply ekleyin.");

await closeDatabase();

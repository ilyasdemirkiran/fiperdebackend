/**
 * Firebase'den JWT'ye geçişte şifresi olmayan kullanıcılara toplu tek kullanımlık şifre belirleme kodu üretir.
 * Kodlar sudo panelindeki anahtar ikonuyla üretilenle aynıdır (girişte "Şifremi unuttum / kodum var").
 * Sistem SMS göndermez: çıktıdaki JSON'dan mesajlar hazırlanıp kullanıcılara elle iletilir.
 *
 * Varsayılan: kuru çalıştırma (yalnızca kimlere kod üretileceğini sayar, hiçbir şey yazmaz).
 *
 * Kullanım:
 *   bun --env-file=.env scripts/create-reset-codes.ts
 *   bun --env-file=.env scripts/create-reset-codes.ts --apply --out codes.json [--ttl-days 7] [--include-with-password]
 *
 * --apply                  kodları üretip yazar
 * --out <dosya>            --apply ile zorunlu; kodlar JSON olarak bu dosyaya yazılır (stdout'ta veritabanı logları var)
 * --ttl-days N             geçerlilik (varsayılan 7 gün; paneldeki tekli kod 72 saat)
 * --include-with-password  şifresi olanlara da kod üretir (varsayılan: atlanır)
 *
 * Aynı kullanıcıya yeniden kod üretmek eskisini geçersiz kılar.
 */
import {closeDatabase, connectDatabase} from "@/config/database";
import {
  getCompaniesCollection,
  getUserCredentialsCollection,
  getUsersCollection,
} from "@/repositories/collections/core.collections";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import {generateNumericCode, hashSecret} from "@/utils/password";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const includeWithPassword = args.includes("--include-with-password");
const outIndex = args.indexOf("--out");
const outPath = outIndex >= 0 ? args[outIndex + 1] : undefined;
if (apply && !outPath) {
  console.error("--apply ile --out <dosya> zorunlu");
  process.exit(1);
}
const ttlIndex = args.indexOf("--ttl-days");
const ttlDays = ttlIndex >= 0 ? Number(args[ttlIndex + 1]) : 7;
if (!Number.isFinite(ttlDays) || ttlDays <= 0 || ttlDays > 30) {
  console.error("--ttl-days 1 ile 30 arasında olmalı");
  process.exit(1);
}

await connectDatabase();

const companies = await getCompaniesCollection().find({}).toArray();
const companyNames = new Map(companies.map((c) => [c._id!.toString(), c.name]));
const users = await getUsersCollection().find({}).toArray();
const credentials = await getUserCredentialsCollection().find({}).toArray();
const hasPassword = new Set(credentials.filter((c) => !!c.passwordHash).map((c) => c._id));

const targets = users
  .filter((u) => !!u.phoneNumber)
  .filter((u) => includeWithPassword || !hasPassword.has(u._id!))
  .sort((a, b) => {
    const ca = companyNames.get(a.companyId ?? "") ?? "~";
    const cb = companyNames.get(b.companyId ?? "") ?? "~";
    return ca.localeCompare(cb, "tr") || `${a.name} ${a.surname}`.localeCompare(`${b.name} ${b.surname}`, "tr");
  });

console.error(
  `Kullanıcı: ${users.length}, şifresi olan: ${hasPassword.size}, kod üretilecek: ${targets.length}` +
  ` (firmasız: ${targets.filter((u) => !u.companyId || !companyNames.has(u.companyId)).length}), geçerlilik: ${ttlDays} gün`,
);

if (!apply) {
  console.error("Kuru çalıştırma: hiçbir şey yazılmadı. Kod üretmek için --apply.");
  await closeDatabase();
  process.exit(0);
}

const repo = new UserCredentialsRepository();
const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
const output = [];

for (const user of targets) {
  const code = generateNumericCode(6);
  await repo.setResetCode(user._id!, {
    codeHash: await hashSecret(code),
    expiresAt,
    attempts: 0,
    createdBy: "script:create-reset-codes",
    createdAt: new Date(),
  });
  output.push({
    companyId: user.companyId ?? null,
    companyName: (user.companyId && companyNames.get(user.companyId)) || null,
    userId: user._id,
    name: user.name,
    surname: user.surname,
    phoneNumber: user.phoneNumber,
    role: user.role,
    code,
    expiresAt: expiresAt.toISOString(),
  });
}

await Bun.write(outPath!, JSON.stringify(output, null, 2));
console.error(`${output.length} kod üretildi → ${outPath}, son geçerlilik ${expiresAt.toISOString()}`);

await closeDatabase();
process.exit(0);

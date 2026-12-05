/**
 * Küçük resmi olmayan (thumbnail endpoint'inden önce yüklenmiş) görseller için küçük resim üretir.
 * Zorunlu değil: küçük resim ilk istekte zaten üretilir. Bu script ilk galeri açılışındaki
 * üretim gecikmesini ve sunucu yükünü önceden halletmek için.
 *
 * Endpoint'in kullandığı servis metodunu çağırır (aynı boyut/kalite, GridFS'e kayıt).
 * Tekrar çalıştırmak güvenli: küçük resmi olanlar atlanır.
 *
 * Kullanım (önce kuru çalıştırma: yalnızca sayar, sonra --apply):
 *   bun --env-file=.env.local scripts/backfill-thumbnails.ts
 *   bun --env-file=.env.local scripts/backfill-thumbnails.ts --apply
 *   bun --env-file=.env.local scripts/backfill-thumbnails.ts --apply --company <companyId>
 * Production: --env-file=.env
 */
import {closeDatabase, connectDatabase, waitForPendingIndexCreations} from "@/config/database";
import {getCompaniesCollection} from "@/repositories/collections/core.collections";
import {getCustomerImagesCollection} from "@/repositories/collections/customer.collections";
import {CustomerImageService} from "@/services/customer-image.service";
import {THUMBNAIL_MIME_TYPE} from "@/utils/thumbnail";
import {logger} from "@/utils/logger";
import {ObjectId} from "mongodb";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const companyArgIndex = args.indexOf("--company");
const onlyCompanyId = companyArgIndex >= 0 ? args[companyArgIndex + 1] : undefined;
/** Aynı anda üretilen küçük resim sayısı (sharp CPU kullanır; canlı sunucuyu boğmasın). */
const CONCURRENCY = 4;

// Servisin görsel başına info logları çıktıyı boğmasın
logger.info = () => {};

await connectDatabase();

const companies = await getCompaniesCollection()
  .find(onlyCompanyId ? {_id: new ObjectId(onlyCompanyId)} : {}, {projection: {_id: 1, name: 1}})
  .toArray();
const service = new CustomerImageService();

let totalMissing = 0;
let totalDone = 0;
let totalFailed = 0;

for (const company of companies) {
  const companyId = company._id.toString();
  const missing = await getCustomerImagesCollection(companyId)
    .find({thumbnailFileId: {$exists: false}} as any, {projection: {_id: 1}})
    .toArray();

  if (missing.length === 0) {
    continue;
  }
  totalMissing += missing.length;
  console.log(`${company.name ?? "-"} (${companyId}): ${missing.length} görsel`);

  if (!apply) {
    continue;
  }

  let done = 0;
  let failed = 0;
  const queue = missing.map((image) => image._id!.toString());
  const worker = async () => {
    for (let imageId = queue.shift(); imageId; imageId = queue.shift()) {
      try {
        const {mimeType} = await service.getThumbnailData(companyId, imageId);
        // Üretilemeyen görselde servis orijinali döner
        mimeType === THUMBNAIL_MIME_TYPE ? done++ : failed++;
      } catch (error) {
        failed++;
        console.error(`  ${imageId}: ${error instanceof Error ? error.message : error}`);
      }
    }
  };
  await Promise.all(Array.from({length: CONCURRENCY}, worker));

  totalDone += done;
  totalFailed += failed;
  console.log(`  → ${done} üretildi${failed ? `, ${failed} üretilemedi` : ""}`);
}

console.log(
  apply
    ? `\nToplam: ${totalDone} üretildi, ${totalFailed} üretilemedi (${companies.length} firma tarandı).`
    : `\nToplam ${totalMissing} görselin küçük resmi yok (${companies.length} firma). Üretmek için --apply ekle.`,
);

// getDatabaseForCompany arka planda index oluşturur; bitmeden kapatılırsa yarıda kalır
await waitForPendingIndexCreations();
await closeDatabase();

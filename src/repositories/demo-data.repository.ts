import {type ClientSession, ObjectId} from "mongodb";
import {getClient, getGridFSBucket} from "@/config/database";
import {
  getCompanyProductsCollection,
  getCompanyVendorDocumentsCollection,
  getCompanyVendorsCollection,
  getVendorPriceRateCollection,
} from "@/repositories/collections/core.collections";
import {
  getCustomerImageLabelsCollection,
  getCustomerImagesCollection,
  getCustomerNotesCollection,
  getCustomersCollection,
  getSalesCollection,
} from "@/repositories/collections/customer.collections";
import {getQuoteItemLabelCollection, getQuotesCollection} from "@/repositories/collections/quote.collections";
import {getDaySchedulesCollection, getTaskMetasCollection} from "@/repositories/collections/schedule.collections";
import type {DemoDataSummary} from "@/types/company/demo_data";
import {logger} from "@/utils/logger";

type DemoDataPlan = {
  customerIds: ObjectId[];
  vendorIds: ObjectId[];
  labelIds: ObjectId[];
  /** Silinen tedarikçilerin tüm ürünleri + kalan tedarikçilerdeki örnek ürünler */
  productFilter: Record<string, unknown>;
};

/**
 * Kayıtta demo firmadan kopyalanan örnek kayıtlar.
 *
 * Kopyalar demo firmadaki `_id`'lerini korur; yani firmanın kendi `_id`'sinden küçük olan her kayıt örnektir,
 * firmanın sonradan girdiği her kayıt büyüktür (bkz. `copyTenantDatabase`, `StatisticsRepository.findUsage`).
 *
 * Firmanın kendi kaydını bağladığı örnek müşteri / tedarikçi / etiket silinmez: kendi teklifi müşterisiz kalmasın.
 */
export class DemoDataRepository {
  async summarize(companyId: string): Promise<DemoDataSummary> {
    const demo = demoFilter(companyId);
    const plan = await this.plan(companyId);
    const [quotes, sales, products, photos, taskCounts] = await Promise.all([
      getQuotesCollection(companyId).countDocuments(demo),
      getSalesCollection(companyId).countDocuments(demo),
      getCompanyProductsCollection(companyId).countDocuments(plan.productFilter as any),
      getCustomerImagesCollection(companyId).countDocuments(demo),
      getDaySchedulesCollection(companyId)
        .aggregate<{ count: number }>([
          {$unwind: "$tasks"},
          {$match: {"tasks.id": {$lt: companyId.toLowerCase()}}},
          {$count: "count"},
        ])
        .toArray(),
    ]);

    return {
      customers: plan.customerIds.length,
      quotes,
      sales,
      products,
      vendors: plan.vendorIds.length,
      photos,
      tasks: taskCounts[0]?.count ?? 0,
    };
  }

  async deleteAll(companyId: string): Promise<void> {
    const demo = demoFilter(companyId);
    const plan = await this.plan(companyId);
    const images = await getCustomerImagesCollection(companyId)
      .find(demo, {projection: {fileId: 1, thumbnailFileId: 1}})
      .toArray();

    const session = getClient().startSession();
    try {
      await session.withTransaction(async () => {
        const options = {session};
        await getQuotesCollection(companyId).deleteMany(demo, options);
        await getQuoteItemLabelCollection(companyId).deleteMany(demo, options);
        await getSalesCollection(companyId).deleteMany(demo, options);
        await getCustomerNotesCollection(companyId).deleteMany(demo, options);
        await getCustomerImagesCollection(companyId).deleteMany(demo, options);
        await getCustomerImageLabelsCollection(companyId).deleteMany({_id: {$in: plan.labelIds}}, options);
        await getCustomersCollection(companyId).deleteMany({_id: {$in: plan.customerIds}}, options);

        await getCompanyProductsCollection(companyId).deleteMany(plan.productFilter as any, options);
        await getCompanyVendorDocumentsCollection(companyId)
          .deleteMany({$or: [demo, {vendorId: {$in: plan.vendorIds}}]}, options);
        await getVendorPriceRateCollection(companyId).deleteMany({vendorId: {$in: plan.vendorIds}} as any, options);
        await getCompanyVendorsCollection(companyId).deleteMany({_id: {$in: plan.vendorIds}}, options);

        // Firma, örnek günlere kendi görevini eklemiş olabilir: görevler tek tek ayıklanır, yalnızca boş kalan gün silinir
        const demoTask = {id: {$lt: companyId.toLowerCase()}};
        await getDaySchedulesCollection(companyId)
          .updateMany({tasks: {$elemMatch: demoTask}} as any, {$pull: {tasks: demoTask}} as any, options);
        await getDaySchedulesCollection(companyId).deleteMany({...demo, tasks: {$size: 0}} as any, options);
        await getTaskMetasCollection(companyId).deleteMany(demo, options);

        await this.recountImages(companyId, session);
      });
    } finally {
      await session.endSession();
    }

    // GridFS transaction dışında: kayıt silindikten sonra kalan dosya yalnızca yer kaplar, işlemi bozmaz
    const bucket = getGridFSBucket(companyId, "images");
    for (const fileId of images.flatMap((image) => [image.fileId, image.thumbnailFileId])) {
      if (!fileId) continue;
      await bucket.delete(fileId).catch((error) =>
        logger.error("Failed to delete demo image file", error, {companyId, fileId: String(fileId)}));
    }
  }

  /** Kalan örnek müşterilerin fotoğraf sayısı, silinen örnek fotoğrafları saymasın */
  private async recountImages(companyId: string, session: ClientSession): Promise<void> {
    const kept = await getCustomersCollection(companyId)
      .find(demoFilter(companyId), {projection: {_id: 1}, session})
      .toArray();
    for (const {_id} of kept) {
      const imageCount = await getCustomerImagesCollection(companyId)
        .countDocuments({customerId: {$in: bothIdForms([_id!])}} as any, {session});
      await getCustomersCollection(companyId).updateOne({_id}, {$set: {imageCount}}, {session});
    }
  }

  private async plan(companyId: string): Promise<DemoDataPlan> {
    const demo = demoFilter(companyId);
    const own = {_id: {$gt: new ObjectId(companyId)}};
    const ids = async (docs: Promise<{ _id?: ObjectId }[]>) => (await docs).map((doc) => doc._id!);
    const idOnly = {projection: {_id: 1}};

    const [customers, vendors, labels] = await Promise.all([
      ids(getCustomersCollection(companyId).find(demo, idOnly).toArray()),
      ids(getCompanyVendorsCollection(companyId).find(demo, idOnly).toArray()),
      ids(getCustomerImageLabelsCollection(companyId).find(demo, idOnly).toArray()),
    ]);

    // customerId kimi koleksiyonda metin, kimisinde ObjectId
    const ofDemoCustomer = {...own, customerId: {$in: bothIdForms(customers)}} as any;
    const usedCustomers = customers.length === 0 ? [] : (await Promise.all([
      getQuotesCollection(companyId).distinct("customerId", ofDemoCustomer),
      getSalesCollection(companyId).distinct("customerId", ofDemoCustomer),
      getCustomerNotesCollection(companyId).distinct("customerId", ofDemoCustomer),
      getCustomerImagesCollection(companyId).distinct("customerId", ofDemoCustomer),
      getDaySchedulesCollection(companyId)
        .aggregate<{ _id: unknown }>([
          {$unwind: "$tasks"},
          {$match: {"tasks.id": {$gt: companyId.toLowerCase()}, "tasks.customerId": {$in: bothIdForms(customers)}}},
          {$group: {_id: "$tasks.customerId"}},
        ])
        .toArray()
        .then((rows) => rows.map((row) => row._id)),
    ])).flat();

    // Master'dan senkronla gelen ürün/belge firmanın kendi emeği değil, tedarikçiyi tutmaz
    const usedVendors = vendors.length === 0 ? [] : (await Promise.all([
      getCompanyProductsCollection(companyId)
        .distinct("vendorId", {...own, vendorId: {$in: vendors}, sourceProductId: {$exists: false}} as any),
      getCompanyVendorDocumentsCollection(companyId)
        .distinct("vendorId", {...own, vendorId: {$in: vendors}, sourceDocumentId: {$exists: false}} as any),
    ])).flat();

    const usedLabels = labels.length === 0 ? [] : await getCustomerImagesCollection(companyId)
      .distinct("labels", {...own, labels: {$in: bothIdForms(labels)}} as any);

    const vendorIds = without(vendors, usedVendors);
    return {
      customerIds: without(customers, usedCustomers),
      vendorIds,
      labelIds: without(labels, usedLabels),
      productFilter: {$or: [demo, {vendorId: {$in: vendorIds}}]},
    };
  }
}

const demoFilter = (companyId: string) => ({_id: {$lt: new ObjectId(companyId)}});

const bothIdForms = (ids: ObjectId[]) => [...ids, ...ids.map((id) => id.toHexString())];

const without = (ids: ObjectId[], used: unknown[]) => {
  const usedIds = new Set(used.map(String));
  return ids.filter((id) => !usedIds.has(id.toHexString()));
};

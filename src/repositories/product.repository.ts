import { Collection, ObjectId } from "mongodb";
import { getDatabaseForCompany, getGlobalVendorDatabase } from "@/config/database";
import type { Product } from "@/types/vendor/product/product";
import type { Vendor } from "@/types/vendor/vendor";
import { logger } from "@/utils/logger";
import { getCompanyProductsCollection, getProductPhotosCollection, getProductsCollection } from "@/repositories/collections/core.collections";

/**
 * Liste uçlarının (ürünler sayfası, tedarikçi detayı, teklife ürün ekleme) okuduğu alanlar.
 * createdAt/updatedAt ve vendorName (tedarikçi listesinden gelir) okunmaz: binlerce üründe yanıtın ~%40'ı bunlardı.
 * sourceProductId yanıta yazılmaz, yalnızca `locked` hesabı için okunur.
 */
const LIST_PROJECTION = { name: 1, code: 1, price: 1, currency: 1, salePrice: 1, vatRate: 1, vendorId: 1, description: 1, categoryId: 1, sourceProductId: 1 } as const;

export type ProductListRow = Pick<Product, "_id" | "name" | "code" | "price" | "currency" | "salePrice" | "vatRate" | "vendorId" | "categoryId" | "sourceProductId"> & {
  /** Eski kayıtlarda null olabilir */
  description?: string | null;
};

export class ProductRepository {
  private getCollection(companyId?: string): Collection<Product> {
    if (companyId) {
      return getCompanyProductsCollection(companyId);
    }
    return getProductsCollection();
  }

  private getDatabase(companyId?: string) {
    if (companyId) {
      return getDatabaseForCompany(companyId);
    }
    return getGlobalVendorDatabase();
  }

  async create(product: Omit<Product, "_id">, vendorId?: string, companyId?: string): Promise<Product> {
    try {
      const collection = this.getCollection(companyId);
      const productToInsert: any = {
        ...product,
      };
      if (vendorId) {
        productToInsert.vendorId = new ObjectId(vendorId);
      }
      const result = await collection.insertOne(productToInsert as any);
      logger.info("Product created", { productId: result.insertedId, vendorId, companyId });
      return { ...productToInsert, _id: result.insertedId };
    } catch (error) {
      logger.error("Failed to create product", error);
      throw error;
    }
  }

  async findById(id: string, companyId?: string): Promise<Product | null> {
    try {
      const collection = this.getCollection(companyId);
      return await collection.findOne({ _id: new ObjectId(id) });
    } catch (error) {
      logger.error("Failed to find product by ID", error);
      throw error;
    }
  }

  async findAll(companyId?: string): Promise<Product[]> {
    try {
      const collection = this.getCollection(companyId);
      return await collection.find({}).sort({ name: 1 }).toArray();
    } catch (error) {
      logger.error("Failed to fetch all products", error);
      throw error;
    }
  }

  /** Firmanın tüm ürünleri, yalnızca liste alanlarıyla (ada göre, `name` indeksiyle) */
  async findAllForList(companyId: string): Promise<ProductListRow[]> {
    return await this.getCollection(companyId)
      .find<ProductListRow>({}, { projection: LIST_PROJECTION })
      .sort({ name: 1 })
      .toArray();
  }

  /** Bir tedarikçinin ürünleri, yalnızca liste alanlarıyla */
  async findByVendorIdForList(vendorId: string, companyId: string): Promise<ProductListRow[]> {
    return await this.getCollection(companyId)
      .find<ProductListRow>({ vendorId: new ObjectId(vendorId) }, { projection: LIST_PROJECTION })
      .sort({ name: 1 })
      .toArray();
  }

  async findByVendorIds(vendorIds: string[], companyId?: string): Promise<Product[]> {
    try {
      const collection = this.getCollection(companyId);
      const objectIds = vendorIds.map((id) => new ObjectId(id));
      return await collection
        .find({ vendorId: { $in: objectIds } })
        .sort({ name: 1 })
        .toArray();
    } catch (error) {
      logger.error("Failed to fetch products by vendor IDs", error);
      throw error;
    }
  }

  async findByVendorId(vendorId: string, companyId?: string): Promise<Product[]> {
    try {
      const collection = this.getCollection(companyId);
      return await collection
        .find({ vendorId: new ObjectId(vendorId) })
        .sort({ name: 1 })
        .toArray();
    } catch (error) {
      logger.error("Failed to fetch products by vendor ID", error);
      throw error;
    }
  }

  // ========== ENRICHED (AGGREGATION) METHODS ==========

  async findEnrichedByVendorIds(vendorIds: ObjectId[], companyId?: string): Promise<(Product & { vendor?: Vendor })[]> {
    try {
      const db = this.getDatabase(companyId);
      return await db
        .collection<Product>("products")
        .aggregate<Product & { vendor?: Vendor }>([
          { $match: { vendorId: { $in: vendorIds } } },
          {
            $lookup: {
              from: "vendors",
              localField: "vendorId",
              foreignField: "_id",
              as: "vendorArr",
            },
          },
          {
            $addFields: {
              vendor: { $arrayElemAt: ["$vendorArr", 0] },
            },
          },
          { $unset: "vendorArr" },
          { $sort: { name: 1 } },
        ])
        .toArray();
    } catch (error) {
      logger.error("Failed to fetch enriched products by vendor IDs", error);
      throw error;
    }
  }

  async findEnrichedAll(companyId?: string): Promise<(Product & { vendor?: Vendor })[]> {
    try {
      const db = this.getDatabase(companyId);
      return await db
        .collection<Product>("products")
        .aggregate<Product & { vendor?: Vendor }>([
          {
            $lookup: {
              from: "vendors",
              localField: "vendorId",
              foreignField: "_id",
              as: "vendorArr",
            },
          },
          {
            $addFields: {
              vendor: { $arrayElemAt: ["$vendorArr", 0] },
            },
          },
          { $unset: "vendorArr" },
          { $sort: { name: 1 } },
        ])
        .toArray();
    } catch (error) {
      logger.error("Failed to fetch all enriched products", error);
      throw error;
    }
  }

  async findEnrichedById(id: string, companyId?: string): Promise<(Product & { vendor?: Vendor }) | null> {
    try {
      const db = this.getDatabase(companyId);
      const result = await db
        .collection<Product>("products")
        .aggregate<Product & { vendor?: Vendor }>([
          { $match: { _id: new ObjectId(id) } },
          {
            $lookup: {
              from: "vendors",
              localField: "vendorId",
              foreignField: "_id",
              as: "vendorArr",
            },
          },
          {
            $addFields: {
              vendor: { $arrayElemAt: ["$vendorArr", 0] },
            },
          },
          { $unset: "vendorArr" },
        ])
        .toArray();
      return result[0] ?? null;
    } catch (error) {
      logger.error("Failed to fetch enriched product by ID", error);
      throw error;
    }
  }

  /** Ürünlerden biri verilen tedarikçilerin kaynağından mı geliyor */
  async hasSourced(companyId: string, productIds: string[], vendorIds: string[]): Promise<boolean> {
    const found = await this.getCollection(companyId).findOne(
      {
        _id: { $in: productIds.map((id) => new ObjectId(id)) },
        vendorId: { $in: vendorIds.map((id) => new ObjectId(id)) },
        sourceProductId: { $exists: true },
      },
      { projection: { _id: 1 } }
    );
    return !!found;
  }

  /** Ürünleri gruba alır; null gruptan çıkarır. Değişen ürün sayısını döner. `companyId` yoksa ana (tedarikçi) ürünler. */
  async setCategory(companyId: string | undefined, productIds: string[], categoryId: string | null): Promise<number> {
    const result = await this.getCollection(companyId).updateMany(
      { _id: { $in: productIds.map((id) => new ObjectId(id)) } },
      categoryId === null ? { $unset: { categoryId: "" } } : { $set: { categoryId } }
    );
    return result.modifiedCount;
  }

  /** Silinen grubun ürünleri grupsuz kalır */
  async clearCategory(companyId: string, categoryId: string): Promise<void> {
    await this.getCollection(companyId).updateMany({ categoryId }, { $unset: { categoryId: "" } });
  }

  async update(
    id: string,
    updates: Partial<Product>,
    companyId?: string,
    unset: (keyof Product)[] = []
  ): Promise<Product | null> {
    try {
      const collection = this.getCollection(companyId);
      return await collection.findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: updates, ...(unset.length > 0 && { $unset: Object.fromEntries(unset.map((field) => [field, ""])) }) },
        { returnDocument: "after" }
      );
    } catch (error) {
      logger.error("Failed to update product", error);
      throw error;
    }
  }

  async bulkUpdate(
    updates: { productId: string; data: Partial<Product> }[],
    vendorId?: string,
    companyId?: string
  ): Promise<number> {
    try {
      const collection = this.getCollection(companyId);
      const bulkOps = updates.map(({ productId, data }) => {
        const filter: any = { _id: new ObjectId(productId) };
        if (vendorId) {
          filter.vendorId = new ObjectId(vendorId);
        }
        return {
          updateOne: {
            filter,
            update: { $set: data },
          },
        };
      });
      const result = await collection.bulkWrite(bulkOps);
      logger.info("Products bulk updated", { count: result.modifiedCount, vendorId, companyId });
      return result.modifiedCount;
    } catch (error) {
      logger.error("Failed to bulk update products", error);
      throw error;
    }
  }

  /** Toplu $set + $unset (master → firma kopyası senkronu). */
  async bulkSetFields(
    updates: { productId: string; set: Partial<Product>; unset: string[] }[],
    companyId?: string
  ): Promise<number> {
    if (updates.length === 0) return 0;
    const result = await this.getCollection(companyId).bulkWrite(
      updates.map(({ productId, set, unset }) => {
        const update: Record<string, unknown> = { $set: set };
        if (unset.length > 0) {
          update.$unset = Object.fromEntries(unset.map((field) => [field, ""]));
        }
        return { updateOne: { filter: { _id: new ObjectId(productId) }, update } };
      })
    );
    return result.modifiedCount;
  }

  /** Ürünlerin master bağını siler: başka kaynağa bağlanacak tedarikçinin ürünleri firmanın kendi ürünü sayılır */
  async clearSource(vendorId: string, companyId: string): Promise<void> {
    await this.getCollection(companyId).updateMany({ vendorId: new ObjectId(vendorId) }, { $unset: { sourceProductId: "" } });
  }

  /** Karekodun gösterdiği ürün: firmanın kendi ürünü ya da tedarikçinin ürününün firmadaki kopyası */
  async findByQrId(qrId: string, companyId: string): Promise<Product | null> {
    return (
      (await this.findById(qrId, companyId)) ??
      (await this.getCollection(companyId).find({ sourceProductId: qrId }).sort({ _id: -1 }).limit(1).next())
    );
  }

  /** Ürünle birlikte fotoğrafları da silinir (bütün silme yolları buradan geçer) */
  private async deletePhotos(productIds: string[], companyId?: string): Promise<void> {
    if (productIds.length > 0) await getProductPhotosCollection(companyId).deleteMany({ productId: { $in: productIds } });
  }

  async delete(id: string, companyId?: string): Promise<boolean> {
    try {
      const collection = this.getCollection(companyId);
      const result = await collection.deleteOne({ _id: new ObjectId(id) });
      const deleted = result.deletedCount > 0;

      if (deleted) {
        await this.deletePhotos([id], companyId);
        logger.info("Product deleted", { productId: id, companyId });
      }

      return deleted;
    } catch (error) {
      logger.error("Failed to delete product", error);
      throw error;
    }
  }

  async deleteByVendorId(vendorId: string, companyId?: string): Promise<number> {
    try {
      const collection = this.getCollection(companyId);
      const filter = { vendorId: new ObjectId(vendorId) };
      const ids = await collection.find(filter, { projection: { _id: 1 } }).toArray();
      const result = await collection.deleteMany(filter);
      await this.deletePhotos(ids.map((product) => String(product._id)), companyId);
      logger.info("Products deleted for vendor", { vendorId, count: result.deletedCount, companyId });
      return result.deletedCount;
    } catch (error) {
      logger.error("Failed to delete products by vendor ID", error);
      throw error;
    }
  }

  async bulkCreate(products: Omit<Product, "_id">[], vendorId?: string, companyId?: string): Promise<Product[]> {
    try {
      if (products.length === 0) return [];
      const collection = this.getCollection(companyId);
      const productsToInsert = products.map((p) => {
        const item: any = { ...p };
        if (vendorId) {
          item.vendorId = new ObjectId(vendorId);
        }
        return item;
      });
      const result = await collection.insertMany(productsToInsert as any);
      logger.info("Products bulk created", { count: result.insertedCount, vendorId, companyId });
      return productsToInsert.map((p, i) => ({ ...p, _id: result.insertedIds[i] }));
    } catch (error) {
      logger.error("Failed to bulk create products", error);
      throw error;
    }
  }

  async bulkDelete(productIds: string[], vendorId?: string, companyId?: string): Promise<number> {
    try {
      const collection = this.getCollection(companyId);
      const objectIds = productIds.map((id) => new ObjectId(id));
      const filter: any = { _id: { $in: objectIds } };
      if (vendorId) {
        filter.vendorId = new ObjectId(vendorId);
      }
      const ids = await collection.find(filter, { projection: { _id: 1 } }).toArray();
      const result = await collection.deleteMany(filter);
      await this.deletePhotos(ids.map((product) => String(product._id)), companyId);
      logger.info("Products bulk deleted", { count: result.deletedCount, vendorId, companyId });
      return result.deletedCount;
    } catch (error) {
      logger.error("Failed to bulk delete products", error);
      throw error;
    }
  }

  async exists(id: string, companyId?: string): Promise<boolean> {
    try {
      const collection = this.getCollection(companyId);
      const count = await collection.countDocuments({ _id: new ObjectId(id) });
      return count > 0;
    } catch (error) {
      logger.error("Failed to check product existence", error);
      throw error;
    }
  }
}

import type { Collection, Filter } from "mongodb";
import { getProductCategoriesCollection } from "@/repositories/collections/core.collections";
import type { ProductCategoryDb } from "@/types/vendor/product/product_category";

export class ProductCategoryRepository {
  private getCollection(companyId: string): Collection<ProductCategoryDb> {
    return getProductCategoriesCollection(companyId);
  }

  /** Firmanın kendi grupları ve hazır gruplardaki ayarları */
  async findAll(companyId: string): Promise<ProductCategoryDb[]> {
    return await this.getCollection(companyId).find({}).toArray();
  }

  async create(companyId: string, category: ProductCategoryDb): Promise<void> {
    await this.getCollection(companyId).insertOne(category);
  }

  /** Verilen alanları yazar; hazır grubun ayarı ilk değişiklikte oluşur */
  async upsert(
    companyId: string,
    id: string,
    set: Partial<Omit<ProductCategoryDb, "_id">>,
    unset: (keyof Omit<ProductCategoryDb, "_id">)[] = []
  ): Promise<void> {
    await this.getCollection(companyId).updateOne(
      { _id: id } as Filter<ProductCategoryDb>,
      {
        $set: set,
        ...(unset.length > 0 && { $unset: Object.fromEntries(unset.map((field) => [field, ""])) }),
      },
      { upsert: true }
    );
  }

  async delete(companyId: string, id: string): Promise<void> {
    await this.getCollection(companyId).deleteOne({ _id: id } as Filter<ProductCategoryDb>);
  }
}

import {Binary, type Collection, ObjectId} from "mongodb";
import {getProductPhotosCollection} from "@/repositories/collections/core.collections";
import {MAX_PRODUCT_PHOTOS, type ProductPhoto} from "@/types/vendor/product/product_photo";
import {isDuplicateKeyError} from "@/repositories/supplier-link.repository";

/** `companyId` yoksa tedarikçi kataloğunun (ortak veritabanı) fotoğrafları */
export type PhotoOwner = {productId: string; companyId?: string};

export class ProductPhotoRepository {
  private getCollection(companyId?: string): Collection<ProductPhoto> {
    return getProductPhotosCollection(companyId);
  }

  /** Eklenme sırasıyla kimlikler */
  async listIds({productId, companyId}: PhotoOwner): Promise<string[]> {
    const rows = await this.getCollection(companyId).find({productId}, {projection: {_id: 1}}).sort({_id: 1}).toArray();
    return rows.map((row) => row._id.toHexString());
  }

  /**
   * Fotoğrafı olan ürünler ve fotoğraf kimlikleri, eklenme sırasıyla; `productIds` yoksa firmanın bütün ürünleri.
   * Resimler belgenin içinde: sorgu yalnızca (productId, _id) indeksinden okunur.
   */
  async listIdsByProduct(companyId?: string, productIds?: string[]): Promise<Map<string, string[]>> {
    const byProduct = new Map<string, string[]>();
    if (productIds?.length === 0) return byProduct;
    const rows = this.getCollection(companyId)
      .find({productId: productIds ? {$in: productIds} : {$gt: ""}}, {projection: {_id: 1, productId: 1}})
      .sort({productId: 1, _id: 1});
    for await (const row of rows) {
      const ids = byProduct.get(row.productId);
      if (ids) ids.push(row._id.toHexString());
      else byProduct.set(row.productId, [row._id.toHexString()]);
    }
    return byProduct;
  }

  /** Boş yere yazar; yer kalmadıysa `null` */
  async add({productId, companyId}: PhotoOwner, image: Buffer, thumbnail: Buffer): Promise<string | null> {
    const collection = this.getCollection(companyId);
    for (let attempt = 0; attempt <= MAX_PRODUCT_PHOTOS; attempt++) {
      const taken = new Set((await collection.find({productId}, {projection: {slot: 1}}).toArray()).map((row) => row.slot));
      const slot = Array.from({length: MAX_PRODUCT_PHOTOS}, (_, i) => i).find((i) => !taken.has(i));
      if (slot === undefined) return null;
      try {
        const _id = new ObjectId();
        await collection.insertOne({_id, productId, slot, image: new Binary(image), thumbnail: new Binary(thumbnail)});
        return _id.toHexString();
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error; // yeri başka istek aldı: sıradakini dene
      }
    }
    return null;
  }

  async read({productId, companyId}: PhotoOwner, photoId: string, size: "image" | "thumbnail"): Promise<Buffer | null> {
    const row = await this.getCollection(companyId).findOne({_id: new ObjectId(photoId), productId}, {projection: {[size]: 1}});
    return row ? Buffer.from(row[size].buffer) : null;
  }

  async delete({productId, companyId}: PhotoOwner, photoId: string): Promise<boolean> {
    return (await this.getCollection(companyId).deleteOne({_id: new ObjectId(photoId), productId})).deletedCount > 0;
  }
}

import type {Binary, ObjectId} from "mongodb";

/** Bir üründe en fazla bu kadar fotoğraf olur */
export const MAX_PRODUCT_PHOTOS = 5;

/**
 * Ürün fotoğrafı. Firmanın kendi ürünününki firmanın veritabanında, tedarikçi kataloğundaki ürününki ortak
 * tedarikçi veritabanında durur; bağlı perdeci onu kendi kopyası üzerinden okur, kopyalanmaz.
 */
export interface ProductPhoto {
  _id: ObjectId;
  productId: string;
  /** 0–4; (productId, slot) tekildir: aynı anda gelen istekler de sınırı aşamaz */
  slot: number;
  /** İkisi de WebP; yüklenen dosyadan yeniden üretilir, EXIF (konum vb.) taşımaz */
  image: Binary;
  thumbnail: Binary;
}

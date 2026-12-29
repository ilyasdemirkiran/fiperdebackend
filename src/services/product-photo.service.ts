import {ObjectId} from "mongodb";
import sharp from "sharp";
import {AppError} from "@/middleware/error-handler";
import {type PhotoOwner, ProductPhotoRepository} from "@/repositories/product-photo.repository";
import {CompanyRepository} from "@/repositories/company.repository";
import {ProductRepository} from "@/repositories/product.repository";
import {VendorRepository} from "@/repositories/vendor.repository";
import {isSupplierManaged} from "@/types/vendor/vendor";
import {makeThumbnail} from "@/utils/thumbnail";

export type PhotoSize = "image" | "thumbnail";

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_DIMENSION = 2000;
const ALLOWED_FORMATS = new Set(["jpeg", "png", "webp"]);

const photoNotFound = () => new AppError(404, "Photo not found", "PHOTO_NOT_FOUND");
const productNotFound = () => new AppError(404, "Product not found", "PRODUCT_NOT_FOUND");
const invalidImage = () => new AppError(400, "File is not a supported image", "INVALID_IMAGE");

/** Yüklenen resmi yeniden üretir: bozuk ya da resim olmayan dosya elenir, EXIF (konum) atılır, yön düzeltilir */
export async function preparePhoto(original: Buffer): Promise<{image: Buffer; thumbnail: Buffer}> {
  try {
    const {format} = await sharp(original).metadata();
    if (!format || !ALLOWED_FORMATS.has(format)) throw invalidImage();
    const image = await sharp(original)
      .rotate()
      .resize({width: MAX_DIMENSION, height: MAX_DIMENSION, fit: "inside", withoutEnlargement: true})
      .webp({quality: 82})
      .toBuffer();
    return {image, thumbnail: await makeThumbnail(image)};
  } catch {
    throw invalidImage();
  }
}

/** Ürün fotoğrafları; kimin değiştirebileceğini ürünün nereden geldiği belirler */
export class ProductPhotoService {
  constructor(
    private readonly photos: ProductPhotoRepository = new ProductPhotoRepository(),
    private readonly products: ProductRepository = new ProductRepository(),
    private readonly vendors: VendorRepository = new VendorRepository(),
    private readonly companies: Pick<CompanyRepository, "findById"> = new CompanyRepository()
  ) {}

  /**
   * Firmanın ürününün fotoğrafları nerede? Bağlı tedarikçinin ürününde tedarikçinin kataloğunda (salt okunur),
   * bağlantı bitince ya da firmanın kendi ürününde firmanın veritabanında.
   */
  async ownerOf(companyId: string, productId: string): Promise<PhotoOwner & {locked: boolean}> {
    const product = ObjectId.isValid(productId) ? await this.products.findById(productId, companyId) : null;
    if (!product) throw productNotFound();
    if (product.sourceProductId && product.vendorId) {
      const vendor = await this.vendors.findById(String(product.vendorId), companyId);
      if (isSupplierManaged(vendor)) return {productId: product.sourceProductId, locked: true};
    }
    return {productId: String(product._id), companyId, locked: false};
  }

  /** Firmanın değiştirebildiği ürün; bağlı tedarikçininkiyse 403 */
  async editableOwnerOf(companyId: string, productId: string): Promise<PhotoOwner> {
    const {locked, ...owner} = await this.ownerOf(companyId, productId);
    if (locked) throw new AppError(403, "Product is managed by the supplier", "SUPPLIER_MANAGED");
    return owner;
  }

  /** Fotoğrafı yalnızca tedarikçi firma ekler; perdeci eskiden eklediğini silebilir */
  async uploadOwnerOf(companyId: string, productId: string): Promise<PhotoOwner> {
    const owner = await this.editableOwnerOf(companyId, productId);
    if (!(await this.companies.findById(companyId))?.isSupplier) {
      throw new AppError(403, "Only supplier companies can add product photos", "SUPPLIER_ONLY");
    }
    return owner;
  }

  async list(owner: PhotoOwner): Promise<string[]> {
    return await this.photos.listIds(owner);
  }

  /** Ürün listeleri için: ürün kimliği → fotoğraf kimlikleri (fotoğrafsız ürün yoktur) */
  async listByProduct(companyId?: string, productIds?: string[]): Promise<Map<string, string[]>> {
    return await this.photos.listIdsByProduct(companyId, productIds);
  }

  async add(owner: PhotoOwner, file: unknown): Promise<string> {
    if (!(file instanceof File) || file.size === 0 || file.size > MAX_UPLOAD_BYTES) throw invalidImage();
    const {image, thumbnail} = await preparePhoto(Buffer.from(await file.arrayBuffer()));
    const id = await this.photos.add(owner, image, thumbnail);
    if (!id) throw new AppError(400, "Product already has the maximum number of photos", "PHOTO_LIMIT");
    return id;
  }

  async read(owner: PhotoOwner, photoId: string, size: PhotoSize): Promise<Buffer> {
    const data = ObjectId.isValid(photoId) ? await this.photos.read(owner, photoId, size) : null;
    if (!data) throw photoNotFound();
    return data;
  }

  async delete(owner: PhotoOwner, photoId: string): Promise<void> {
    if (!ObjectId.isValid(photoId) || !(await this.photos.delete(owner, photoId))) throw photoNotFound();
  }
}

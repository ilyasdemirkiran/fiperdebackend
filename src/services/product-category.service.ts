import { ObjectId } from "mongodb";
import { AppError } from "@/middleware/error-handler";
import { runExclusive } from "@/middleware/serialize-writes";
import { ProductCategoryRepository } from "@/repositories/product-category.repository";
import { ProductRepository } from "@/repositories/product.repository";
import { VendorRepository } from "@/repositories/vendor.repository";
import {
  type CategoryUnit,
  type CreateProductCategoryInput,
  type ProductCategory,
  type ProductCategoryAssignment,
  type ProductCategoryDb,
  isSystemCategoryId,
  SYSTEM_CATEGORIES,
  type UpdateProductCategoryInput,
} from "@/types/vendor/product/product_category";

/** Teklifte ve listede kullanılan varsayılan; grup pileli ama oranı yazılmamışsa */
const DEFAULT_PLEAT = 2;

/** Ad karşılaştırması: boşluk ve Türkçe büyük/küçük harf farkı yok sayılır */
const nameKey = (name: string) => name.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr");

/** Pile sıklığı yalnızca pileli metrede anlamlıdır */
const withPleat = (unit: CategoryUnit, pleat: number | undefined) => (unit === "pleat" ? { pleat: pleat ?? DEFAULT_PLEAT } : {});

type MinSize = Pick<ProductCategoryDb, "minWidth" | "minHeight" | "minArea">;
/** Minimum ölçü yalnızca m²'de anlamlıdır; null / boş alanda minimum yoktur */
const withMinSize = (unit: CategoryUnit, { minWidth, minHeight, minArea }: MinSize) =>
  unit === "m2" ? { ...(minWidth && { minWidth }), ...(minHeight && { minHeight }), ...(minArea && { minArea }) } : {};
/** Firmanın değeri (null dahil) hazır değeri ezer */
const ownOr = (own: number | null | undefined, base: number | undefined) => (own === undefined ? base : own);

/**
 * Ürün grupları. Hazır gruplar kodda durur, veritabanına yazılmaz: yeni ve eski her firmada kendiliğinden vardır.
 * Firma kendi grubunu ekler; hazır grubun yalnızca değiştirdiği ayarı (birim, pile, minimum ölçü, gizli) saklanır.
 */
export class ProductCategoryService {
  constructor(
    private readonly repository: Pick<ProductCategoryRepository, "findAll" | "create" | "upsert" | "delete"> = new ProductCategoryRepository(),
    private readonly productRepository: Pick<ProductRepository, "setCategory" | "clearCategory" | "hasSourced"> = new ProductRepository(),
    private readonly vendorRepository: Pick<VendorRepository, "findSupplierManagedIds"> = new VendorRepository()
  ) {}

  /** Hazır gruplar kendi sırasında, ardından firmanın grupları ada göre. Gizliler de gelir (`hidden`). */
  async list(companyId: string): Promise<ProductCategory[]> {
    const rows = await this.repository.findAll(companyId);
    const byId = new Map(rows.map((row) => [row._id, row]));

    const system = SYSTEM_CATEGORIES.map((base): ProductCategory => {
      const own: Partial<ProductCategoryDb> = byId.get(base.id) ?? {};
      const unit = own.unit ?? base.unit;
      const minSize = {
        minWidth: ownOr(own.minWidth, base.minWidth),
        minHeight: ownOr(own.minHeight, base.minHeight),
        minArea: ownOr(own.minArea, base.minArea),
      };
      return {
        id: base.id,
        name: base.name,
        system: true,
        unit,
        ...withPleat(unit, own.pleat ?? base.pleat),
        ...withMinSize(unit, minSize),
        hidden: own.hidden ?? false,
      };
    });
    const custom = rows
      .filter((row) => !isSystemCategoryId(row._id) && row.name)
      .map((row): ProductCategory => {
        const unit = row.unit ?? "piece";
        return { id: row._id, name: row.name!, system: false, unit, ...withPleat(unit, row.pleat), ...withMinSize(unit, row), hidden: row.hidden ?? false };
      })
      .sort((a, b) => a.name.localeCompare(b.name, "tr"));

    return [...system, ...custom];
  }

  async create(companyId: string, input: CreateProductCategoryInput): Promise<ProductCategory> {
    return runExclusive(`product-categories:${companyId}`, async () => {
      this.assertUniqueName(await this.list(companyId), input.name);
      const category = { name: input.name, unit: input.unit, ...withPleat(input.unit, input.pleat), ...withMinSize(input.unit, input) };
      const id = new ObjectId().toHexString();
      await this.repository.create(companyId, { _id: id, ...category });
      return { id, ...category, system: false, hidden: false };
    });
  }

  async update(companyId: string, id: string, input: UpdateProductCategoryInput): Promise<ProductCategory> {
    return runExclusive(`product-categories:${companyId}`, async () => {
      const categories = await this.list(companyId);
      const current = this.find(categories, id);

      if (input.name !== undefined && input.name !== current.name) {
        if (current.system) throw new AppError(400, "Built-in groups cannot be renamed", "CATEGORY_BUILT_IN");
        this.assertUniqueName(categories, input.name, id);
      }
      const unit = input.unit ?? current.unit;
      const pleat = withPleat(unit, input.pleat ?? current.pleat);

      await this.repository.upsert(
        companyId,
        id,
        {
          ...(input.name !== undefined && !current.system && { name: input.name }),
          ...(input.hidden !== undefined && { hidden: input.hidden }),
          ...((input.unit !== undefined || input.pleat !== undefined) && { unit, ...pleat }),
          ...(input.minWidth !== undefined && { minWidth: input.minWidth }),
          ...(input.minHeight !== undefined && { minHeight: input.minHeight }),
          ...(input.minArea !== undefined && { minArea: input.minArea }),
          // Boş $set Mongo'da hata verir
          ...(Object.keys(input).length === 0 && { hidden: current.hidden }),
        },
        input.unit !== undefined && unit !== "pleat" ? ["pleat"] : []
      );
      return this.find(await this.list(companyId), id);
    });
  }

  /** Firmanın grubunu siler; içindeki ürünler grupsuz kalır. Hazır grup silinmez, gizlenir. */
  async delete(companyId: string, id: string): Promise<void> {
    const category = this.find(await this.list(companyId), id);
    if (category.system) throw new AppError(400, "Built-in groups can only be hidden", "CATEGORY_BUILT_IN");
    // Önce ürünler: yarıda kalırsa silinmiş gruba bağlı ürün kalmaz
    await this.productRepository.clearCategory(companyId, id);
    await this.repository.delete(companyId, id);
  }

  /** Ürünleri topluca gruba alır (null: gruptan çıkarır); değişen ürün sayısını döner */
  async assign(companyId: string, assignments: ProductCategoryAssignment[]): Promise<number> {
    const categories = await this.list(companyId);
    for (const { categoryId } of assignments) {
      if (categoryId !== null) this.find(categories, categoryId);
    }
    // Bağlı tedarikçinin ürününde grubu tedarikçi belirler
    const managedVendorIds = [...(await this.vendorRepository.findSupplierManagedIds(companyId))];
    const productIds = assignments.flatMap((assignment) => assignment.productIds);
    if (managedVendorIds.length > 0 && (await this.productRepository.hasSourced(companyId, productIds, managedVendorIds))) {
      throw new AppError(403, "Product is managed by the supplier", "SUPPLIER_MANAGED");
    }
    let count = 0;
    for (const { categoryId, productIds } of assignments) {
      count += await this.productRepository.setCategory(companyId, productIds, categoryId);
    }
    return count;
  }

  /** Grup firmada yoksa 400 (ürün kaydederken) */
  async assertExists(companyId: string, id: string): Promise<void> {
    if (isSystemCategoryId(id)) return;
    const categories = await this.list(companyId);
    if (!categories.some((c) => c.id === id)) throw new AppError(400, "Product group not found", "CATEGORY_NOT_FOUND");
  }

  private find(categories: ProductCategory[], id: string): ProductCategory {
    const category = categories.find((c) => c.id === id);
    if (!category) throw new AppError(404, "Product group not found", "CATEGORY_NOT_FOUND");
    return category;
  }

  private assertUniqueName(categories: ProductCategory[], name: string, exceptId?: string): void {
    const key = nameKey(name);
    if (categories.some((c) => c.id !== exceptId && nameKey(c.name) === key)) {
      throw new AppError(409, "A product group with this name already exists", "CATEGORY_EXISTS");
    }
  }
}

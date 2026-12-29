import type { Product } from "@/types/vendor/product/product";
import type { Vendor } from "@/types/vendor/vendor";
import type { VendorDocumentMetadata } from "@/types/vendor/vendor_document";

/**
 * Master (global) tedarikçi → firma kopyası senkronunun saf planlama kısmı.
 *
 * Kopyalar master'a `sourceVendorId` / `sourceProductId` / `sourceDocumentId` ile bağlıdır.
 * Bu alanlar gelmeden önce yapılmış eski kopyalar adla (tedarikçi), kod+adla (ürün) ve
 * dosya adı+boyutla (belge) bir kereliğine eşleştirilip bağlanır.
 *
 * Firmanın kendi eklediği (bağsız ve eşleşmeyen) ürün ve belgelere dokunulmaz.
 */

export const SYNCED_VENDOR_FIELDS = ["name", "phone", "city", "district", "address", "description"] as const;
export const SYNCED_PRODUCT_FIELDS = ["name", "code", "price", "currency", "description"] as const;

export type FieldPatch<T> = { set: Partial<T>; unset: string[] };

const normalize = (value: string | undefined) => (value ?? "").trim().toLocaleLowerCase("tr");

export const sameVendorName = (a: string, b: string) => normalize(a) === normalize(b);

const productKey = (product: Pick<Product, "code" | "name">) =>
  `${normalize(product.code)}|${normalize(product.name)}`;

const documentKey = (doc: Pick<VendorDocumentMetadata, "filename" | "size">) =>
  `${normalize(doc.filename)}|${doc.size}`;

/** Kopyanın master'dan farklı olan alanları; master'da boş olan alan kopyadan silinir. */
export function diffFields<T extends Record<string, any>>(
  master: T,
  copy: T,
  fields: readonly (keyof T & string)[]
): FieldPatch<T> {
  const patch: FieldPatch<T> = { set: {}, unset: [] };
  for (const field of fields) {
    const value = master[field];
    if (value === undefined || value === null || value === "") {
      if (copy[field] !== undefined && copy[field] !== null) patch.unset.push(field);
    } else if (copy[field] !== value) {
      (patch.set as Record<string, unknown>)[field] = value;
    }
  }
  return patch;
}

/** Gönderilen alanlardan biri kayıttakinden farklı mı (boş, null ve yok aynı sayılır) */
export const hasChanges = (updates: Record<string, unknown>, current: Record<string, any>): boolean =>
  Object.entries(updates).some(([field, value]) => String(value ?? "") !== String(current[field] ?? ""));

export const isEmptyPatch = (patch: FieldPatch<unknown>) =>
  Object.keys(patch.set as object).length === 0 && patch.unset.length === 0;

export function vendorPatch(master: Vendor, copy: Vendor): FieldPatch<Vendor> {
  const patch = diffFields<Vendor>(master, copy, SYNCED_VENDOR_FIELDS);
  const masterId = master._id!.toString();
  if (copy.sourceVendorId !== masterId) patch.set.sourceVendorId = masterId;
  return patch;
}

export type ProductSyncPlan = {
  /** Kopyada olmayan master ürünler. */
  toCreate: Product[];
  /** Eşleşen kopyalar: master'dan farklı alanlar (+ eksikse sourceProductId). */
  toUpdate: { productId: string; set: Partial<Product>; unset: string[] }[];
  /** Master'da artık olmayan, master'a bağlı kopyalar. */
  toDelete: string[];
};

export function planProductSync(
  masterProducts: Product[],
  copyProducts: Product[],
  vendorName: string,
  /** Bağsız ürünler kod+adla eşleştirilsin mi. Tedarikçi bağlantılarında yalnızca "Birleştir" seçilen ilk aktarımda. */
  options: { adoptUnlinked: boolean; /** Ürün grubu da master'dan gelsin (tedarikçi bağlantısı); yoksa firmanın grubu kalır */ syncCategory?: boolean } = { adoptUnlinked: true }
): ProductSyncPlan {
  const plan: ProductSyncPlan = { toCreate: [], toUpdate: [], toDelete: [] };

  const fields = options.syncCategory ? ([...SYNCED_PRODUCT_FIELDS, "categoryId"] as const) : SYNCED_PRODUCT_FIELDS;
  const linked = new Map<string, Product[]>();
  const legacy = new Map<string, Product[]>();
  for (const copy of copyProducts) {
    const bucket = copy.sourceProductId ? linked : legacy;
    const key = copy.sourceProductId ?? productKey(copy);
    bucket.set(key, [...(bucket.get(key) ?? []), copy]);
  }

  for (const master of masterProducts) {
    const masterId = master._id!.toString();
    const copy = linked.get(masterId)?.shift() ?? (options.adoptUnlinked ? legacy.get(productKey(master))?.shift() : undefined);
    if (!copy) {
      plan.toCreate.push(master);
      continue;
    }
    const patch = diffFields<Product>(master, copy, fields);
    if (copy.vendorName !== vendorName) patch.set.vendorName = vendorName;
    if (copy.sourceProductId !== masterId) patch.set.sourceProductId = masterId;
    if (!isEmptyPatch(patch)) {
      plan.toUpdate.push({ productId: copy._id!.toString(), ...patch });
    }
  }

  // Eşleşmeyen bağlı kopyalar (master'dan silinmiş ya da aynı kaynağın fazlası) silinir.
  for (const copies of linked.values()) {
    plan.toDelete.push(...copies.map((copy) => copy._id!.toString()));
  }

  return plan;
}

export type DocumentSyncPlan = {
  /** Kopyalanacak master belge id'leri. */
  toCreate: string[];
  /** Eski kopyaya master bağı yazılacak. */
  toLink: { documentId: string; sourceDocumentId: string }[];
  toDelete: string[];
};

export function planDocumentSync(
  masterDocuments: VendorDocumentMetadata[],
  copyDocuments: VendorDocumentMetadata[]
): DocumentSyncPlan {
  const plan: DocumentSyncPlan = { toCreate: [], toLink: [], toDelete: [] };

  const linked = new Map<string, VendorDocumentMetadata[]>();
  const legacy = new Map<string, VendorDocumentMetadata[]>();
  for (const copy of copyDocuments) {
    const bucket = copy.sourceDocumentId ? linked : legacy;
    const key = copy.sourceDocumentId ?? documentKey(copy);
    bucket.set(key, [...(bucket.get(key) ?? []), copy]);
  }

  for (const master of masterDocuments) {
    const masterId = master._id!.toString();
    const linkedCopy = linked.get(masterId)?.shift();
    if (linkedCopy) continue;
    const legacyCopy = legacy.get(documentKey(master))?.shift();
    if (legacyCopy) {
      plan.toLink.push({ documentId: legacyCopy._id!.toString(), sourceDocumentId: masterId });
    } else {
      plan.toCreate.push(masterId);
    }
  }

  for (const copies of linked.values()) {
    plan.toDelete.push(...copies.map((copy) => copy._id!.toString()));
  }

  return plan;
}

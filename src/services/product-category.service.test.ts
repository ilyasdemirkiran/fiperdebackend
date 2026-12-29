import { beforeEach, describe, expect, it, mock } from "bun:test";
import { ProductCategoryService } from "./product-category.service";
import { type ProductCategoryDb, SYSTEM_CATEGORIES } from "@/types/vendor/product/product_category";

const companyId = "comp-1";

describe("ProductCategoryService", () => {
  let rows: Map<string, ProductCategoryDb>;
  let products: { setCategory: ReturnType<typeof mock>; clearCategory: ReturnType<typeof mock>; hasSourced: ReturnType<typeof mock> };
  let managedVendorIds: Set<string>;
  let service: ProductCategoryService;

  beforeEach(() => {
    rows = new Map();
    products = { setCategory: mock(async (_c: string, ids: string[]) => ids.length), clearCategory: mock(async () => {}), hasSourced: mock(async () => true) };
    managedVendorIds = new Set();
    service = new ProductCategoryService(
      {
        findAll: async () => [...rows.values()].map((row) => ({ ...row })),
        create: async (_companyId, row) => void rows.set(row._id, row),
        upsert: async (_companyId, id, set, unset = []) => {
          const next: any = { ...(rows.get(id) ?? { _id: id }), ...set };
          for (const field of unset) delete next[field];
          rows.set(id, next);
        },
        delete: async (_companyId, id) => void rows.delete(id),
      },
      products as any,
      { findSupplierManagedIds: async () => managedVendorIds }
    );
  });

  const get = async (id: string) => (await service.list(companyId)).find((c) => c.id === id);

  it("gives every company the built-in groups without storing anything", async () => {
    const list = await service.list(companyId);
    expect(list.map((c) => c.id)).toEqual(SYSTEM_CATEGORIES.map((c) => c.id));
    expect(list.every((c) => c.system && !c.hidden)).toBe(true);
    expect(rows.size).toBe(0);
  });

  it("prices sheers and drapes by pleated metre, blinds by m² and accessories by piece", async () => {
    const units = Object.fromEntries((await service.list(companyId)).map((c) => [c.id, c.unit]));
    expect(units).toMatchObject({ tul: "pleat", fon: "pleat", stor: "m2", zebra: "m2", plise: "m2", jaluzi: "m2", dikey: "m2", motor: "piece", aksesuar: "piece" });
    // Korniş pilesiz düz metredir: varsayılan 1:2 fiyatı ikiye katlardı
    expect(await get("kornis")).toMatchObject({ unit: "pleat", pleat: 1 });
    expect(await get("stor")).not.toHaveProperty("pleat");
  });

  it("stores only what the company changed on a built-in group", async () => {
    expect(await service.update(companyId, "zebra", { hidden: true })).toMatchObject({ id: "zebra", hidden: true, unit: "m2" });
    expect([...rows.values()]).toEqual([{ _id: "zebra", hidden: true }]);
    expect((await service.update(companyId, "zebra", { hidden: false })).hidden).toBe(false);
  });

  it("changes a group's unit and drops the pleat ratio when it no longer applies", async () => {
    expect(await service.update(companyId, "tul", { pleat: 3 })).toMatchObject({ unit: "pleat", pleat: 3 });
    const byPiece = await service.update(companyId, "tul", { unit: "piece" });
    expect(byPiece.unit).toBe("piece");
    expect(byPiece).not.toHaveProperty("pleat");
    expect(rows.get("tul")).not.toHaveProperty("pleat");
  });

  it("starts blinds with the market's minimum size and keeps it off other units", async () => {
    for (const id of ["stor", "zebra", "dikey"]) expect(await get(id)).toMatchObject({ minWidth: 100, minHeight: 200 });
    // Jaluzi ve plisede kenar değil toplam alan tamamlanır
    for (const id of ["plise", "jaluzi"]) {
      const category = await get(id);
      expect(category).toMatchObject({ minArea: 1 });
      expect(category).not.toHaveProperty("minWidth");
      expect(category).not.toHaveProperty("minHeight");
    }
    for (const id of ["tul", "katlamali", "aksesuar", "stor"]) expect(await get(id)).not.toHaveProperty("minArea");
    for (const id of ["tul", "katlamali", "aksesuar"]) expect(await get(id)).not.toHaveProperty("minWidth");

    expect(await service.update(companyId, "stor", { unit: "piece" })).not.toHaveProperty("minHeight");
  });

  it("changes or removes the minimum one side at a time, and the removal sticks", async () => {
    expect(await service.update(companyId, "stor", { minWidth: 60 })).toMatchObject({ minWidth: 60, minHeight: 200 });
    const cleared = await service.update(companyId, "stor", { minWidth: null, minHeight: null });
    expect(cleared).not.toHaveProperty("minWidth");
    expect(cleared).not.toHaveProperty("minHeight");
    // Başka ayar değişince ya da birim gidip gelince hazır değer geri gelmez
    await service.update(companyId, "stor", { hidden: true });
    await service.update(companyId, "stor", { unit: "piece" });
    expect(await service.update(companyId, "stor", { unit: "m2" })).not.toHaveProperty("minWidth");

    expect(await service.update(companyId, "jaluzi", { minArea: 1.5 })).toMatchObject({ minArea: 1.5 });
    expect(await service.update(companyId, "jaluzi", { minArea: null })).not.toHaveProperty("minArea");
  });

  it("saves a minimum on a company group only when it is priced by m²", async () => {
    expect(await service.create(companyId, { name: "Halı", unit: "m2", minWidth: 80 })).toMatchObject({ minWidth: 80 });
    expect(await service.create(companyId, { name: "Kumaş", unit: "pleat", minWidth: 80 })).not.toHaveProperty("minWidth");
  });

  it("creates a company group and lists it after the built-in ones", async () => {
    const created = await service.create(companyId, { name: "Halı", unit: "m2", pleat: 3 });
    expect(created).toMatchObject({ name: "Halı", unit: "m2", system: false, hidden: false });
    expect(created).not.toHaveProperty("pleat");
    expect((await service.list(companyId)).at(-1)?.id).toBe(created.id);
  });

  it("rejects a name that already exists, also a built-in or differently cased one", async () => {
    await service.create(companyId, { name: "Döşemelik", unit: "pleat" });
    await expect(service.create(companyId, { name: " DÖŞEMELİK ", unit: "m2" })).rejects.toMatchObject({ code: "CATEGORY_EXISTS" });
    await expect(service.create(companyId, { name: "stor", unit: "m2" })).rejects.toMatchObject({ code: "CATEGORY_EXISTS" });
  });

  it("renames a company group but not a built-in one", async () => {
    const { id } = await service.create(companyId, { name: "Halı", unit: "m2" });
    expect((await service.update(companyId, id, { name: "Halı & Kilim" })).name).toBe("Halı & Kilim");
    await expect(service.update(companyId, "tul", { name: "Perde" })).rejects.toMatchObject({ code: "CATEGORY_BUILT_IN" });
  });

  it("deletes a company group after freeing its products, never a built-in one", async () => {
    const { id } = await service.create(companyId, { name: "Halı", unit: "m2" });
    await service.delete(companyId, id);
    expect(products.clearCategory).toHaveBeenCalledWith(companyId, id);
    expect(await get(id)).toBeUndefined();
    await expect(service.delete(companyId, "tul")).rejects.toMatchObject({ code: "CATEGORY_BUILT_IN" });
  });

  it("assigns products in bulk and changes nothing when one group is unknown", async () => {
    const assignments = [{ categoryId: "tul", productIds: ["a", "b"] }, { categoryId: null, productIds: ["c"] }];
    expect(await service.assign(companyId, assignments)).toBe(3);
    expect(products.setCategory).toHaveBeenCalledWith(companyId, ["c"], null);

    products.setCategory.mockClear();
    await expect(service.assign(companyId, [assignments[0]!, { categoryId: "yok", productIds: ["d"] }])).rejects.toMatchObject({ code: "CATEGORY_NOT_FOUND" });
    expect(products.setCategory).not.toHaveBeenCalled();
  });

  it("does not regroup products managed by a linked supplier", async () => {
    managedVendorIds.add("vendor-1");
    await expect(service.assign(companyId, [{ categoryId: "tul", productIds: ["a"] }])).rejects.toMatchObject({ code: "SUPPLIER_MANAGED" });
    expect(products.hasSourced).toHaveBeenCalledWith(companyId, ["a"], ["vendor-1"]);
    expect(products.setCategory).not.toHaveBeenCalled();
  });
});

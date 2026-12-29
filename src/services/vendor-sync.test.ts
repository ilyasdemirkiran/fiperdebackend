import { describe, expect, it } from "bun:test";
import { ObjectId } from "mongodb";
import { diffFields, planDocumentSync, planProductSync, vendorPatch } from "./vendor-sync";

const product = (data: Record<string, unknown>) =>
  ({ _id: new ObjectId(), currency: "TRY", price: 10, createdAt: {}, ...data }) as any;

describe("vendor-sync", () => {
  it("diffFields sets changed values and unsets emptied ones", () => {
    const patch = diffFields({ name: "A", phone: undefined } as any, { name: "B", phone: "+90" } as any, ["name", "phone"]);
    expect(patch.set).toEqual({ name: "A" });
    expect(patch.unset).toEqual(["phone"]);
  });

  it("vendorPatch links the copy to its master", () => {
    const master = { _id: new ObjectId(), name: "V" } as any;
    const patch = vendorPatch(master, { _id: new ObjectId(), name: "V" } as any);
    expect(patch.set.sourceVendorId).toBe(master._id.toString());
  });

  it("vendorPatch copies the master's description and clears a removed one", () => {
    const master = { _id: new ObjectId(), name: "V", description: "Web: v.com" } as any;
    expect(vendorPatch(master, { _id: new ObjectId(), name: "V" } as any).set.description).toBe("Web: v.com");
    const cleared = vendorPatch({ ...master, description: undefined }, { _id: new ObjectId(), name: "V", description: "eski" } as any);
    expect(cleared.unset).toContain("description");
  });

  it("planProductSync keeps the group the company gave to its copy", () => {
    const master = product({ name: "Tül", code: "T1", price: 20 });
    const copy = product({ name: "Tül", code: "T1", price: 10, sourceProductId: master._id.toString(), vendorName: "V", categoryId: "tul" });
    const [update] = planProductSync([master], [copy], "V").toUpdate;
    expect(update).toMatchObject({ set: { price: 20 }, unset: [] });
    expect(update!.set).not.toHaveProperty("categoryId");
  });

  it("planProductSync creates, updates linked, links legacy, deletes removed and keeps company-own", () => {
    const kept = product({ name: "Fiyat", code: "F1", price: 5 });
    const renamed = product({ name: "Yeni Ad", code: "R1" });
    const added = product({ name: "Eklenen", code: "E1" });
    const legacyMaster = product({ name: "Eski", code: "L1", price: 20 });

    const copies = [
      product({ name: "Fiyat", code: "F1", price: 4, sourceProductId: kept._id.toString(), vendorName: "V" }),
      product({ name: "Eski Ad", code: "R1", sourceProductId: renamed._id.toString(), vendorName: "V" }),
      product({ name: "eski ", code: "l1", price: 15, vendorName: "V" }), // eski kopya: kod+ad ile eşleşir
      product({ name: "Silinen", code: "S1", sourceProductId: new ObjectId().toString(), vendorName: "V" }),
      product({ name: "Firmanın", code: "O1", vendorName: "V" }), // firmanın kendi ürünü
    ];

    const plan = planProductSync([kept, renamed, added, legacyMaster], copies, "V");
    expect(plan.toCreate.map((p) => p.code)).toEqual(["E1"]);
    expect(plan.toDelete).toEqual([copies[3]._id.toString()]);
    expect(plan.toUpdate).toHaveLength(3);
    const legacyUpdate = plan.toUpdate.find((u) => u.productId === copies[2]._id.toString())!;
    expect(legacyUpdate.set.sourceProductId).toBe(legacyMaster._id.toString());
    expect(legacyUpdate.set.price).toBe(20);
  });

  it("planDocumentSync copies new, links legacy and deletes removed", () => {
    const masterA = { _id: new ObjectId(), filename: "a.pdf", size: 1 } as any;
    const masterB = { _id: new ObjectId(), filename: "b.pdf", size: 2 } as any;
    const copies = [
      { _id: new ObjectId(), filename: "a.pdf", size: 1 },
      { _id: new ObjectId(), filename: "x.pdf", size: 3, sourceDocumentId: new ObjectId().toString() },
    ] as any[];

    const plan = planDocumentSync([masterA, masterB], copies);
    expect(plan.toCreate).toEqual([masterB._id.toString()]);
    expect(plan.toLink).toEqual([{ documentId: copies[0]._id.toString(), sourceDocumentId: masterA._id.toString() }]);
    expect(plan.toDelete).toEqual([copies[1]._id.toString()]);
  });
});

describe("planProductSync for supplier connections", () => {
  const master = {_id: new ObjectId(), name: "Tül", code: "T1", price: 12, currency: "TRY"} as any;
  const own = {_id: new ObjectId(), name: "Tül", code: "T1", price: 7, currency: "TRY", vendorName: "Kumaş"} as any;

  it("leaves the dealer's own product alone unless the vendor is being merged", () => {
    const plan = planProductSync([master], [own], "Kumaş", {adoptUnlinked: false});
    expect(plan.toCreate).toEqual([master]);
    expect(plan.toUpdate).toEqual([]);
    expect(planProductSync([master], [own], "Kumaş", {adoptUnlinked: true}).toUpdate).toHaveLength(1);
  });
});

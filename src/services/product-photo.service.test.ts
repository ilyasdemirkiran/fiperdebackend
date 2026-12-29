import {beforeEach, describe, expect, it} from "bun:test";
import {ObjectId} from "mongodb";
import sharp from "sharp";
import {preparePhoto, ProductPhotoService} from "@/services/product-photo.service";
import {ProductService} from "@/services/product.service";

const companyId = new ObjectId().toHexString();
const sourceProductId = new ObjectId().toHexString();
const vendorId = new ObjectId();

const photoFile = async () =>
  new File([new Uint8Array(await sharp({create: {width: 3000, height: 1500, channels: 3, background: "red"}})
    .withExif({IFD0: {Copyright: "gizli"}}).jpeg().toBuffer())], "a.jpg");

describe("product photos", () => {
  let supplierLink: string | undefined;
  let added: any[];
  let full: boolean;
  let isSupplier: boolean;
  let service: ProductPhotoService;
  const linked = {_id: new ObjectId(), vendorId, sourceProductId, name: "Tül", price: 10, currency: "TRY"};
  const own = {_id: new ObjectId(), name: "Bizim", price: 5, currency: "TRY"};
  const products = {
    findById: async (id: string) => [linked, own].find((p) => String(p._id) === id) ?? null,
    findEnrichedById: async (id: string) => {
      const product = [linked, own].find((p) => String(p._id) === id);
      return product ? {...product, ...("vendorId" in product && {vendor: {supplierLink}})} : null;
    },
    findByQrId: async (id: string) => [linked, own].find((p) => String(p._id) === id || (p as any).sourceProductId === id) ?? null,
  };

  beforeEach(() => {
    supplierLink = "active";
    added = [];
    full = false;
    isSupplier = false;
    const repository = {
      add: async (owner: any, image: Buffer) => (full ? null : (added.push({owner, image}), "id")),
      listIds: async (owner: any) => [owner.companyId ? "own-photo" : "supplier-photo"],
    };
    service = new ProductPhotoService(repository as any, products as any, {findById: async () => ({supplierLink})} as any, {findById: async () => ({isSupplier})} as any);
  });

  it("reads a linked product's photos from the supplier and refuses changes", async () => {
    const id = String(linked._id);
    expect(await service.ownerOf(companyId, id)).toEqual({productId: sourceProductId, locked: true});
    await expect(service.editableOwnerOf(companyId, id)).rejects.toMatchObject({statusCode: 403});
  });

  it("gives the dealer its own photos after the link ends", async () => {
    supplierLink = "ended";
    expect(await service.editableOwnerOf(companyId, String(linked._id))).toEqual({productId: String(linked._id), companyId});
  });

  it("lets only supplier companies add photos, and never to a linked product", async () => {
    const id = String(own._id);
    await expect(service.uploadOwnerOf(companyId, id)).rejects.toMatchObject({statusCode: 403, code: "SUPPLIER_ONLY"});
    expect(await service.editableOwnerOf(companyId, id)).toEqual({productId: id, companyId});
    isSupplier = true;
    expect(await service.uploadOwnerOf(companyId, id)).toEqual({productId: id, companyId});
    await expect(service.uploadOwnerOf(companyId, String(linked._id))).rejects.toMatchObject({code: "SUPPLIER_MANAGED"});
  });

  it("does not find products of other companies or malformed ids", async () => {
    for (const id of [new ObjectId().toHexString(), "x"]) {
      await expect(service.ownerOf(companyId, id)).rejects.toMatchObject({statusCode: 404});
    }
  });

  it("re-encodes the upload without EXIF and limits its size", async () => {
    await service.add({productId: "p", companyId}, await photoFile());
    const {format, width, exif} = await sharp(added[0].image).metadata();
    expect({format, width, exif}).toEqual({format: "webp", width: 2000, exif: undefined});
  });

  it("rejects files that are not images and a sixth photo", async () => {
    await expect(preparePhoto(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>"))).rejects.toMatchObject({statusCode: 400});
    await expect(service.add({productId: "p"}, new File(["merhaba"], "a.jpg"))).rejects.toMatchObject({statusCode: 400});
    await expect(service.add({productId: "p"}, null)).rejects.toMatchObject({statusCode: 400});
    full = true;
    await expect(service.add({productId: "p"}, await photoFile())).rejects.toMatchObject({code: "PHOTO_LIMIT"});
  });

  it("keeps the supplier's QR id on the dealer's copy, also after the link ends", async () => {
    const rates = {findByVendorIds: async () => []};
    const productService = new ProductService(products as any, {} as any, rates as any, {} as any, service);
    const id = String(linked._id);
    expect(await productService.getProduct(companyId, id)).toMatchObject({qrId: sourceProductId, locked: true, photos: ["supplier-photo"]});
    supplierLink = "ended";
    expect(await productService.getProduct(companyId, id)).toMatchObject({qrId: sourceProductId, photos: ["own-photo"]});
    expect(await productService.getProduct(companyId, String(own._id))).toMatchObject({qrId: String(own._id)});
    expect(await productService.findByQrId(companyId, sourceProductId)).toMatchObject({name: "Tül"});
    expect(await productService.findByQrId(companyId, new ObjectId().toHexString())).toBeNull();
    expect(await productService.findByQrId(companyId, "bozuk")).toBeNull();
  });

  it("lists the supplier's photos on a linked product and the company's own on the others", async () => {
    const calls: any[] = [];
    const photos = {
      list: async () => [],
      listByProduct: async (company?: string, ids?: string[]) => {
        calls.push([company, ids]);
        return new Map(company ? [[String(own._id), ["own"]], [String(linked._id), ["stale"]]] : [[sourceProductId, ["s1", "s2"]]]);
      },
    };
    let managed = new Set([String(vendorId)]);
    const bare = {_id: new ObjectId(), name: "Fotoğrafsız", price: 1, currency: "TRY"};
    const productService = new ProductService(
      {findAllForList: async () => [linked, own, bare]} as any,
      {findSupplierManagedIds: async () => managed} as any,
      {findAll: async () => []} as any,
      {} as any,
      photos
    );
    const list = async () => (await productService.listAllProductsForCompany(companyId)).map((p) => p.photos);
    expect(await list()).toEqual([["s1", "s2"], ["own"], undefined]);
    expect(calls).toEqual([[companyId, undefined], [undefined, [sourceProductId]]]);
    managed = new Set();
    expect(await list()).toEqual([["stale"], ["own"], undefined]);
  });
});

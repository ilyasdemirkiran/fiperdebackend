import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {Hono} from "hono";
import {cors} from "hono/cors";
import type {Env} from "@/types/hono";
import {createProductSchema, productRoutes, updateProductSchema} from "./product.routes";
import {ProductService} from "@/services/product.service";
import {UserRepository} from "@/repositories/user.repository";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import {signAuthToken} from "@/utils/jwt";
import {errorHandler} from "@/middleware/error-handler";

describe("createProductSchema - optional code", () => {
  const base = {name: "Tül", price: 10, currency: "TRY"};

  it("accepts a product without a code and turns an empty code into null", () => {
    expect(createProductSchema.parse(base)).not.toHaveProperty("code");
    expect(createProductSchema.parse({...base, code: "  "}).code).toBeNull();
    expect(createProductSchema.parse({...base, code: null}).code).toBeNull();
    expect(createProductSchema.parse({...base, code: " A "}).code).toBe("A");
  });

  it("rejects a code longer than 100 characters", () => {
    expect(createProductSchema.safeParse({...base, code: "x".repeat(101)}).success).toBe(false);
  });
});

describe("product name, vendor and description", () => {
  const base = {name: "Tül", price: 10, currency: "TRY"};

  it("trims the name and rejects one made of spaces only", () => {
    expect(createProductSchema.parse({...base, name: "  Tül  "}).name).toBe("Tül");
    expect(createProductSchema.safeParse({...base, name: "     "}).success).toBe(false);
    expect(updateProductSchema.safeParse({name: "     "}).success).toBe(false);
  });

  it("creates without a vendor and description when they are empty or null", () => {
    for (const empty of ["", "  ", null]) {
      const input = createProductSchema.parse({...base, vendorId: empty, description: empty});
      expect(input.vendorId).toBeUndefined();
      expect(input.description).toBeUndefined();
    }
  });

  it("tells an emptied field from one that was not sent on update", () => {
    expect(updateProductSchema.parse({vendorId: "", description: "  "})).toEqual({vendorId: null, description: null});
    expect(updateProductSchema.parse({vendorId: null, description: null})).toEqual({vendorId: null, description: null});
    expect(updateProductSchema.parse({name: "Fon"})).toEqual({name: "Fon"});
  });
});

describe("Product list routes - conditional GET", () => {
  let app: Hono<Env>;
  let spies: Array<{ mockRestore: () => void }> = [];
  let listAll: ReturnType<typeof spyOn>;

  beforeEach(() => {
    const user = {_id: "user-1", name: "Ayşe", surname: "K", companyId: "comp1", role: "user", phoneNumber: "+905551112233"};
    app = new Hono<Env>();
    app.onError(errorHandler);
    app.use("/*", cors());
    app.route("/api/products", productRoutes);
    spies.push(spyOn(UserRepository.prototype, "findById").mockImplementation(async () => user as any));
    spies.push(spyOn(UserCredentialsRepository.prototype, "findById").mockResolvedValue({_id: "user-1", tokenVersion: 0} as any));
    listAll = spyOn(ProductService.prototype, "listAllProductsForCompany").mockResolvedValue([
      {_id: "p1", name: "Kadife", code: "KD-01", price: 100, currency: "TRY"},
    ] as any);
    spies.push(listAll);
    spies.push(spyOn(ProductService.prototype, "listProductsByVendor").mockResolvedValue([] as any));
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    spies = [];
  });

  const auth = async () => ({Authorization: `Bearer ${await signAuthToken("user-1", 0)}`, Origin: "https://fisoft.app"});

  it("sends an ETag and asks the client to revalidate every time", async () => {
    const res = await app.request("/api/products/list/all", {headers: await auth()});
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]+"$/);
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(((await res.json()) as any).data).toHaveLength(1);
  });

  it("answers 304 without a body when the list is unchanged (also for nginx's weak ETag)", async () => {
    const first = await app.request("/api/products/list/all", {headers: await auth()});
    const tag = first.headers.get("ETag")!;

    for (const ifNoneMatch of [tag, `W/${tag}`]) {
      const res = await app.request("/api/products/list/all", {headers: {...(await auth()), "If-None-Match": ifNoneMatch}});
      expect(res.status).toBe(304);
      expect(await res.text()).toBe("");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    }
  });

  it("answers 200 with the new list once it changes", async () => {
    const first = await app.request("/api/products/list/all", {headers: await auth()});
    listAll.mockResolvedValue([{_id: "p1", name: "Kadife", code: "KD-01", price: 120, currency: "TRY"}] as any);

    const res = await app.request("/api/products/list/all", {
      headers: {...(await auth()), "If-None-Match": first.headers.get("ETag")!},
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data[0].price).toBe(120);
  });

  it("uses the same conditional GET for a vendor's products", async () => {
    const first = await app.request("/api/products/vendor/507f191e810c19729de860ea", {headers: await auth()});
    expect(first.headers.get("ETag")).toBeTruthy();
    const res = await app.request("/api/products/vendor/507f191e810c19729de860ea", {
      headers: {...(await auth()), "If-None-Match": first.headers.get("ETag")!},
    });
    expect(res.status).toBe(304);
  });
});

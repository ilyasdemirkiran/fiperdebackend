import {describe, expect, it, mock} from "bun:test";
import {Hono} from "hono";
import type {Env} from "@/types/hono";
import {bumpCatalogVersionOnWrite} from "./catalog-version";

const setup = (companyId: string | null = "c1") => {
  const repo = {bumpCatalogVersion: mock(async () => {})};
  const app = new Hono<Env>();
  app.use("/api/products/*", bumpCatalogVersionOnWrite(repo as any));
  const inner = new Hono<Env>();
  inner.use("*", async (c, next) => {
    c.set("user", {_id: "u1", companyId, role: "user"} as any);
    await next();
  });
  inner.get("/", (c) => c.json({ok: true}));
  inner.post("/", (c) => c.json({ok: true}, 201));
  inner.put("/bad", (c) => c.json({ok: false}, 400));
  app.route("/api/products", inner);
  return {app, repo};
};

describe("bumpCatalogVersionOnWrite", () => {
  it("bumps the company's version after a successful write", async () => {
    const {app, repo} = setup();
    const res = await app.request("/api/products", {method: "POST"});
    expect(res.status).toBe(201);
    expect(repo.bumpCatalogVersion).toHaveBeenCalledWith("c1");
  });

  it("does not bump on reads", async () => {
    const {app, repo} = setup();
    await app.request("/api/products");
    expect(repo.bumpCatalogVersion).not.toHaveBeenCalled();
  });

  it("does not bump when the write fails", async () => {
    const {app, repo} = setup();
    await app.request("/api/products/bad", {method: "PUT"});
    expect(repo.bumpCatalogVersion).not.toHaveBeenCalled();
  });

  it("does nothing without a company", async () => {
    const {app, repo} = setup(null);
    await app.request("/api/products", {method: "POST"});
    expect(repo.bumpCatalogVersion).not.toHaveBeenCalled();
  });
});

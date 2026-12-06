import {describe, expect, it} from "bun:test";
import {Hono} from "hono";
import type {Env} from "@/types/hono";
import {managementAuthMiddleware} from "./management-auth";

const appWithRole = (role: string) => {
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("user", {_id: "u1", companyId: "c1", role} as any);
    await next();
  });
  app.get("/management/x", managementAuthMiddleware, (c) => c.text("ok"));
  return app;
};

describe("managementAuthMiddleware", () => {
  it.each(["user", "admin"])("rejects role %s with 403", async (role) => {
    const res = await appWithRole(role).request("/management/x");
    expect(res.status).toBe(403);
  });

  it("allows sudo", async () => {
    const res = await appWithRole("sudo").request("/management/x");
    expect(res.status).toBe(200);
  });
});

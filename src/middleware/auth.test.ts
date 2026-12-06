import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {Hono} from "hono";
import type {Env} from "@/types/hono";
import {authMiddleware, requireCompany} from "./auth";
import {UserRepository} from "@/repositories/user.repository";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import {signAuthToken} from "@/utils/jwt";
import {signAttachmentLink} from "@/utils/attachment-link";
import {sign} from "hono/jwt";

describe("authMiddleware", () => {
  let app: Hono<Env>;
  let spies: Array<{ mockRestore: () => void }> = [];
  const user = {_id: "user-1", name: "Ali", surname: "Veli", companyId: "comp1", role: "admin", phoneNumber: "+905551112233"};

  beforeEach(() => {
    app = new Hono<Env>();
    app.get("/protected", authMiddleware, (c) => c.json({userId: c.get("user")._id}));
    spies.push(spyOn(UserRepository.prototype, "findById").mockResolvedValue(user as any));
    spies.push(spyOn(UserCredentialsRepository.prototype, "findById").mockResolvedValue({_id: "user-1", tokenVersion: 2} as any));
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    spies = [];
  });

  const call = (authorization?: string) =>
    app.request("/protected", {headers: authorization ? {Authorization: authorization} : {}});

  it("rejects a request without Authorization header", async () => {
    const res = await call();
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error.code).toBe("AUTH_ERROR");
  });

  it("rejects a non-Bearer Authorization header", async () => {
    const token = await signAuthToken("user-1", 2);
    expect((await call(`Basic ${token}`)).status).toBe(401);
  });

  it("rejects a malformed token", async () => {
    expect((await call("Bearer not-a-jwt")).status).toBe(401);
  });

  it("rejects a token signed with another secret", async () => {
    const now = Math.floor(Date.now() / 1000);
    const forged = await sign({sub: "user-1", tv: 2, iat: now, exp: now + 60}, "another-secret-0123456789abcdef0123456789", "HS256");
    expect((await call(`Bearer ${forged}`)).status).toBe(401);
  });

  it("rejects an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = await sign({sub: "user-1", tv: 2, iat: now - 120, exp: now - 60}, process.env.JWT_SECRET!, "HS256");
    expect((await call(`Bearer ${expired}`)).status).toBe(401);
  });

  it("rejects a token whose version no longer matches (password changed)", async () => {
    const stale = await signAuthToken("user-1", 1);
    const res = await call(`Bearer ${stale}`);
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error.message).toBe("Session expired");
  });

  it("rejects a token of a deleted user", async () => {
    (UserRepository.prototype.findById as any).mockResolvedValue(null);
    const token = await signAuthToken("user-1", 2);
    expect((await call(`Bearer ${token}`)).status).toBe(401);
  });

  it("does not accept a public attachment link token as a session", async () => {
    const {token} = await signAttachmentLink("att-1", "comp1");
    expect((await call(`Bearer ${token}`)).status).toBe(401);
  });

  it("passes the user to the handler for a valid token", async () => {
    const token = await signAuthToken("user-1", 2);
    const res = await call(`Bearer ${token}`);
    expect(res.status).toBe(200);
    expect((await res.json()) as any).toEqual({userId: "user-1"});
  });

  it("treats a missing credentials record as token version 0", async () => {
    (UserCredentialsRepository.prototype.findById as any).mockResolvedValue(null);
    const token = await signAuthToken("user-1", 0);
    expect((await call(`Bearer ${token}`)).status).toBe(200);
  });
});

describe("requireCompany", () => {
  const appFor = (companyId: string | undefined) => {
    const app = new Hono<Env>();
    app.use("*", async (c, next) => {
      c.set("user", {_id: "u1", companyId, role: "user"} as any);
      await next();
    });
    app.get("/scoped", requireCompany, (c) => c.text("ok"));
    return app;
  };

  it("blocks a user without a company (removed from company) with 403 COMPANY_REQUIRED", async () => {
    const res = await appFor(undefined).request("/scoped");
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error.reason).toBe("COMPANY_REQUIRED");
  });

  it("blocks an empty company id", async () => {
    expect((await appFor("").request("/scoped")).status).toBe(403);
  });

  it("lets a user with a company through", async () => {
    const res = await appFor("comp1").request("/scoped");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});

import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {Hono} from "hono";
import type {Env} from "@/types/hono";
import {customerRoutes} from "./customer.routes";
import {CustomerService} from "@/services/customer.service";
import {UserRepository} from "@/repositories/user.repository";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import {signAuthToken} from "@/utils/jwt";
import {errorHandler} from "@/middleware/error-handler";

describe("Customer routes - access", () => {
  let app: Hono<Env>;
  let user: any;
  let spies: Array<{ mockRestore: () => void }> = [];
  let allActive: ReturnType<typeof spyOn>;
  let all: ReturnType<typeof spyOn>;
  let remove: ReturnType<typeof spyOn>;

  beforeEach(() => {
    user = {_id: "user-1", name: "Ayşe", surname: "K", companyId: "comp1", role: "user", phoneNumber: "+905551112233"};
    app = new Hono<Env>();
    app.onError(errorHandler);
    app.route("/api/customers", customerRoutes);
    spies.push(spyOn(UserRepository.prototype, "findById").mockImplementation(async () => user));
    spies.push(spyOn(UserCredentialsRepository.prototype, "findById").mockResolvedValue({_id: "user-1", tokenVersion: 0} as any));
    allActive = spyOn(CustomerService.prototype, "getAllActiveCustomers").mockResolvedValue([{_id: "c1", status: "active"}] as any);
    all = spyOn(CustomerService.prototype, "getAllCustomers").mockResolvedValue([{_id: "c1"}, {_id: "c2", status: "inactive"}] as any);
    remove = spyOn(CustomerService.prototype, "deleteCustomer").mockResolvedValue(undefined);
    spies.push(allActive, all, remove);
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    spies = [];
  });

  const auth = async () => ({Authorization: `Bearer ${await signAuthToken("user-1", 0)}`});

  it("returns 401 without a session", async () => {
    expect((await app.request("/api/customers/all")).status).toBe(401);
  });

  it("returns 403 COMPANY_REQUIRED for a user removed from their company (no shared fi_undefined database)", async () => {
    user.companyId = undefined;
    const res = await app.request("/api/customers/all", {headers: await auth()});
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error.reason).toBe("COMPANY_REQUIRED");
    expect(allActive).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
  });

  it("lists only active customers for the user role", async () => {
    const res = await app.request("/api/customers/all", {headers: await auth()});
    expect(res.status).toBe(200);
    expect(allActive).toHaveBeenCalledWith("comp1");
    expect(all).not.toHaveBeenCalled();
    expect(((await res.json()) as any).data).toHaveLength(1);
  });

  it.each(["admin", "sudo"])("lists passive customers too for %s", async (role) => {
    user.role = role;
    const res = await app.request("/api/customers/all", {headers: await auth()});
    expect(all).toHaveBeenCalledWith("comp1");
    expect(((await res.json()) as any).data).toHaveLength(2);
  });

  it("passes the caller's role to delete (user role only deactivates)", async () => {
    const res = await app.request("/api/customers/c1", {method: "DELETE", headers: await auth()});
    expect(res.status).toBe(200);
    expect(remove).toHaveBeenCalledWith("comp1", "c1", "user");
  });

  it("answers a malformed JSON body with 400, not a sign-out 401", async () => {
    const res = await app.request("/api/customers", {
      method: "POST",
      body: "{bad",
      headers: {...(await auth()), "Content-Type": "application/json"},
    });
    expect(res.status).toBe(400);
  });
});

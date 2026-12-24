import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import crypto from "crypto";
import {Hono} from "hono";
import axios from "axios";
import {buildUserBasket, payTRPublicRoutes, payTRRoutes} from "./payTRRoutes";
import {SUBSCRIPTION_PLANS} from "@/services/subscription-plans";
import type {SubscriptionPlan} from "@/types/subscription/subscription";
import {UserRepository} from "@/repositories/user.repository";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import {signAuthToken} from "@/utils/jwt";
import type {Env} from "@/types/hono";
import {SubscriptionService} from "@/services/subscription.service";
import {AppError, errorHandler} from "@/middleware/error-handler";

const key = process.env.PAYTR_MERCHANT_KEY!;
const salt = process.env.PAYTR_MERCHANT_SALT!;

const callbackBody = (overrides: Record<string, string> = {}) => {
  const base = {
    merchant_oid: "6a76d8d32b19d9a2fcfbad70ID6b1192f0e248f3197dfad041",
    status: "success",
    total_amount: "90000",
    payment_amount: "90000",
    currency: "TL",
    test_mode: "0",
    payment_type: "card",
    failed_reason_code: "",
    failed_reason_msg: "",
    ...overrides,
  };
  const hash =
    overrides.hash ??
    crypto.createHmac("sha256", key).update(base.merchant_oid + salt + base.status + base.total_amount).digest("base64");
  return new URLSearchParams({...base, hash});
};

describe("POST /api/payTRPublic/callback", () => {
  let app: Hono;
  let renew: ReturnType<typeof spyOn>;

  beforeEach(() => {
    app = new Hono();
    app.onError(errorHandler);
    app.route("/api/payTRPublic", payTRPublicRoutes);
    renew = spyOn(SubscriptionService.prototype, "renewSubscription").mockResolvedValue(undefined);
  });

  afterEach(() => renew.mockRestore());

  const post = (body: URLSearchParams) =>
    app.request("/api/payTRPublic/callback", {
      method: "POST",
      body,
      headers: {"Content-Type": "application/x-www-form-urlencoded"},
    });

  it("rejects a forged notification (wrong hash) without touching subscriptions", async () => {
    const res = await post(callbackBody({hash: "forged"}));
    expect(await res.text()).toBe("HASH FAILED");
    expect(renew).not.toHaveBeenCalled();
  });

  it("rejects a notification whose amount was changed after signing", async () => {
    const body = callbackBody();
    body.set("total_amount", "1");
    expect(await (await post(body)).text()).toBe("HASH FAILED");
    expect(renew).not.toHaveBeenCalled();
  });

  it("activates the subscription of the company in the order id", async () => {
    const res = await post(callbackBody());
    expect(await res.text()).toBe("OK");
    expect(renew).toHaveBeenCalledWith({
      companyId: "6a76d8d32b19d9a2fcfbad70",
      paytrMerchantOid: "6a76d8d32b19d9a2fcfbad70ID6b1192f0e248f3197dfad041",
      paytrPaymentAmount: 90000,
    });
  });

  it("acknowledges a failed payment without activating anything", async () => {
    const res = await post(callbackBody({status: "failed"}));
    expect(await res.text()).toBe("OK");
    expect(renew).not.toHaveBeenCalled();
  });

  it("acknowledges (OK) a payment for a company that already has a subscription, so PayTR stops retrying", async () => {
    renew.mockRejectedValue(new AppError(400, "Subscription already exists", "SUBSCRIPTION_EXISTS"));
    const res = await post(callbackBody());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("does not swallow unexpected errors (PayTR will retry)", async () => {
    renew.mockRejectedValue(new Error("db down"));
    const res = await post(callbackBody());
    expect(res.status).toBe(500);
  });
});

describe("PayTR user_basket", () => {
  const decode = (basket: string) => JSON.parse(Buffer.from(basket, "base64").toString("utf8"));

  it("matches the payment amount of each plan", () => {
    for (const plan of ["monthly", "semiannual", "yearly"] as const) {
      const [[name, unitPrice, qty]] = decode(buildUserBasket(plan));
      expect(name).toContain("Fi-Perde");
      expect(qty).toBe(1);
      expect(Math.round(Number(unitPrice) * 100)).toBe(SUBSCRIPTION_PLANS[plan].amountKurus);
    }
    expect(decode(buildUserBasket("yearly"))[0][1]).toBe("7200.00");
  });
});

describe("POST /api/payTR/token", () => {
  let app: Hono<Env>;
  let spies: Array<{mockRestore: () => void}> = [];
  let authToken: string;

  beforeEach(async () => {
    authToken = await signAuthToken("user-1", 0);
    spies.push(spyOn(UserCredentialsRepository.prototype, "findById").mockResolvedValue({_id: "user-1", tokenVersion: 0} as any));
    spies.push(
      spyOn(UserRepository.prototype, "findById").mockResolvedValue({
        _id: "user-1", name: "Ahmet", surname: "Yılmaz", companyId: "6a76d8d32b19d9a2fcfbad70", role: "admin", phoneNumber: "+905551234567",
      } as any),
    );
    spies.push(spyOn(SubscriptionService.prototype, "getSubscription").mockResolvedValue(null as any));
    app = new Hono<Env>();
    app.onError(errorHandler);
    app.route("/api/payTR", payTRRoutes);
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    spies = [];
  });

  const requestToken = (plan: string = "yearly") =>
    app.request("/api/payTR/token", {
      method: "POST",
      headers: {Authorization: `Bearer ${authToken}`, "Content-Type": "application/json"},
      body: JSON.stringify({plan}),
    });

  // KDV hariç 750 / 3.600 / 6.000 ₺ + %20 KDV, kuruş cinsinden
  it.each<[SubscriptionPlan, string]>([
    ["monthly", "90000"],
    ["semiannual", "432000"],
    ["yearly", "720000"],
  ])("sends the %s amount and a matching basket", async (plan, amount) => {
    const post = spyOn(axios, "post").mockResolvedValue({data: {status: "success", token: "tok"}} as any);
    spies.push(post);

    const res = await requestToken(plan);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).token).toBe("tok");

    const params = post.mock.calls[0]![1] as URLSearchParams;
    expect(params.get("payment_amount")).toBe(amount);
    expect(params.get("user_basket")).toBe(buildUserBasket(plan));
  });

  it("rejects an unknown plan without contacting PayTR", async () => {
    const post = spyOn(axios, "post").mockResolvedValue({data: {status: "success", token: "tok"}} as any);
    spies.push(post);

    const res = await requestToken("weekly");
    expect(res.status).toBe(400);
    expect(post).not.toHaveBeenCalled();
  });

  it("returns a PayTR rejection in the standard error envelope", async () => {
    spies.push(spyOn(axios, "post").mockResolvedValue({data: {status: "failed", reason: "bad hash"}} as any));

    const res = await requestToken();
    expect(res.status).toBe(502);
    const json = (await res.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error.reason).toBe("PAYTR_TOKEN_FAILED");
    expect(json.error.message).toBe("bad hash");
  });

  it("reports an unreachable PayTR as PAYTR_UNAVAILABLE", async () => {
    spies.push(spyOn(axios, "post").mockRejectedValue(new Error("ECONNRESET")));

    const res = await requestToken();
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.reason).toBe("PAYTR_UNAVAILABLE");
  });
});

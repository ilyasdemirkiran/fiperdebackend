import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import crypto from "crypto";
import {Hono} from "hono";
import {payTRPublicRoutes} from "./payTRRoutes";
import {SubscriptionService} from "@/services/subscription.service";
import {AppError, errorHandler} from "@/middleware/error-handler";

const key = process.env.PAYTR_MERCHANT_KEY!;
const salt = process.env.PAYTR_MERCHANT_SALT!;

const callbackBody = (overrides: Record<string, string> = {}) => {
  const base = {
    merchant_oid: "6a76d8d32b19d9a2fcfbad70ID6b1192f0e248f3197dfad041",
    status: "success",
    total_amount: "180000",
    payment_amount: "180000",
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
      paytrPaymentAmount: 180000,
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

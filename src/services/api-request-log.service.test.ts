import { describe, expect, test } from "bun:test";
import { parseClientPlatform, shouldLogApiRequest } from "@/services/api-request-log.service";

describe("shouldLogApiRequest", () => {
  test("logs firm API calls", () => {
    expect(shouldLogApiRequest("GET", "/api/customers")).toBe(true);
    expect(shouldLogApiRequest("POST", "/api/customers/123/sales")).toBe(true);
    expect(shouldLogApiRequest("GET", "/api/auth/me")).toBe(true);
  });

  test("skips noisy, panel and public paths", () => {
    expect(shouldLogApiRequest("POST", "/api/presence/heartbeat")).toBe(false);
    expect(shouldLogApiRequest("GET", "/api/update/version")).toBe(false);
    expect(shouldLogApiRequest("GET", "/api/management/companies")).toBe(false);
    expect(shouldLogApiRequest("POST", "/api/payTRPublic/callback")).toBe(false);
    expect(shouldLogApiRequest("GET", "/api/public/x")).toBe(false);
  });

  test("does not treat a shared prefix as excluded", () => {
    expect(shouldLogApiRequest("GET", "/api/publications")).toBe(true);
  });

  test("skips preflight and non-API paths", () => {
    expect(shouldLogApiRequest("OPTIONS", "/api/customers")).toBe(false);
    expect(shouldLogApiRequest("GET", "/health")).toBe(false);
  });
});

describe("parseClientPlatform", () => {
  test("accepts known platforms only", () => {
    expect(parseClientPlatform("ios")).toBe("ios");
    expect(parseClientPlatform("web")).toBe("web");
    expect(parseClientPlatform("windows")).toBeUndefined();
    expect(parseClientPlatform(undefined)).toBeUndefined();
  });
});

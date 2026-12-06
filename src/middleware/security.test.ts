import {beforeEach, describe, expect, it} from "bun:test";
import {Hono} from "hono";
import {botGuard, clientIp, rateLimiter, resetRateLimits} from "./security";

describe("botGuard", () => {
  const app = new Hono();
  app.use("*", botGuard);
  app.get("*", (c) => c.text("ok"));

  it.each(["/index.php", "/.env", "/wp-admin/setup", "/api/../.git/config", "/backup.sql", "/phpmyadmin/"])(
    "drops scanner path %s with 404",
    async (path) => {
      const res = await app.request(path);
      expect(res.status).toBe(404);
    },
  );

  it.each(["/api/customers/all", "/api/quotes/abc", "/health"])("lets %s through", async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
  });
});

describe("clientIp", () => {
  const ipOf = async (headers: Record<string, string>) => {
    const app = new Hono();
    app.get("/", (c) => c.text(clientIp(c)));
    return (await app.request("/", {headers})).text();
  };

  it("prefers X-Real-IP set by nginx", async () => {
    expect(await ipOf({"x-real-ip": "1.1.1.1", "x-forwarded-for": "9.9.9.9, 1.1.1.1"})).toBe("1.1.1.1");
  });

  it("uses the last X-Forwarded-For hop (added by the proxy), not the client-written first one", async () => {
    expect(await ipOf({"x-forwarded-for": "6.6.6.6, 2.2.2.2"})).toBe("2.2.2.2");
  });

  it("falls back to unknown", async () => {
    expect(await ipOf({})).toBe("unknown");
  });
});

describe("rateLimiter", () => {
  const app = new Hono();
  app.use("*", rateLimiter);
  app.get("*", (c) => c.text("ok"));

  beforeEach(() => resetRateLimits());

  const hit = (headers: Record<string, string>, path = "/api/customers") => app.request(path, {headers});

  it("returns 429 after 500 requests per minute from one IP", async () => {
    for (let i = 0; i < 500; i++) {
      const res = await hit({"x-real-ip": "3.3.3.3"});
      expect(res.status).toBe(200);
    }
    const blocked = await hit({"x-real-ip": "3.3.3.3"});
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as any).error.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(blocked.headers.get("X-RateLimit-Remaining")).toBe("0");
  });

  it("cannot be bypassed by writing a different X-Forwarded-For on every request", async () => {
    for (let i = 0; i < 500; i++) {
      await hit({"x-real-ip": "4.4.4.4", "x-forwarded-for": `10.0.0.${i % 250}, 4.4.4.4`});
    }
    const res = await hit({"x-real-ip": "4.4.4.4", "x-forwarded-for": "10.9.9.9, 4.4.4.4"});
    expect(res.status).toBe(429);
  });

  it("counts IPs separately", async () => {
    for (let i = 0; i < 501; i++) await hit({"x-real-ip": "5.5.5.5"});
    expect((await hit({"x-real-ip": "5.5.5.6"})).status).toBe(200);
  });

  it("does not count image GETs (gallery grids load many thumbnails)", async () => {
    for (let i = 0; i < 600; i++) await hit({"x-real-ip": "7.7.7.7"}, "/api/customers/images/abc/thumbnail");
    expect((await hit({"x-real-ip": "7.7.7.7"})).status).toBe(200);
  });
});

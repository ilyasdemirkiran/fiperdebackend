import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { corsMiddleware, isAllowedOrigin } from "./cors-origins";

describe("isAllowedOrigin", () => {
  it("allows the web, Netlify and native app origins", () => {
    for (const origin of [
      "https://fisoft.app",
      "https://fiperdetest.netlify.app",
      "https://6a1b2c--fiperde.netlify.app",
      "https://fisoft.tech",
      "https://perde.fisoft.tech",
      "capacitor://localhost",
      "https://localhost",
      "http://localhost:5173",
      "http://127.0.0.1:5180",
    ]) {
      expect(isAllowedOrigin(origin, new Set())).toBe(true);
    }
  });

  it("rejects other sites, look-alikes and other Netlify sites", () => {
    for (const origin of [
      "https://evil.example",
      "https://fisoft.app.evil.example",
      "https://evilfisoft.app",
      "https://attacker.netlify.app",
      "https://x--attacker.netlify.app",
      "http://fisoft.app",
      "https://fisoft.tech.evil.example",
      "https://evilfisoft.tech",
      "https://perde.fisoft.tech.evil.example",
      "https://other.fisoft.tech",
      "http://fisoft.tech",
      "http://perde.fisoft.tech",
      "null",
    ]) {
      expect(isAllowedOrigin(origin, new Set())).toBe(false);
    }
  });

  it("allows extra origins from CORS_ORIGINS", () => {
    expect(isAllowedOrigin("https://partner.example", new Set(["https://partner.example"]))).toBe(true);
  });
});

describe("corsMiddleware", () => {
  const app = new Hono();
  app.use("*", corsMiddleware());
  app.get("/ping", (c) => c.text("pong"));

  it("echoes an allowed origin and answers the preflight", async () => {
    const res = await app.request("/ping", { headers: { Origin: "https://fisoft.app" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("https://fisoft.app");

    const preflight = await app.request("/ping", {
      method: "OPTIONS",
      headers: {
        Origin: "capacitor://localhost",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");
    expect(preflight.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
  });

  it("sends no allow-origin header to other sites", async () => {
    const res = await app.request("/ping", { headers: { Origin: "https://evil.example" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("still serves requests without an Origin (PayTR callback, curl)", async () => {
    const res = await app.request("/ping");
    expect(await res.text()).toBe("pong");
  });
});

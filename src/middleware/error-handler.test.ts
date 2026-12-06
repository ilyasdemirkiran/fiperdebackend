import {describe, expect, it} from "bun:test";
import {Hono} from "hono";
import {z} from "zod";
import {ObjectId} from "mongodb";
import {AppError, errorHandler} from "./error-handler";

const app = new Hono();
app.onError(errorHandler);
app.post("/json", async (c) => c.json(await c.req.json()));
app.get("/id/:id", (c) => c.json({id: new ObjectId(c.req.param("id")).toHexString()}));
app.get("/app-error", () => {
  throw new AppError(409, "Bu telefon numarası zaten kayıtlı", "PHONE_NUMBER_ALREADY_EXISTS");
});
app.get("/zod", () => {
  z.object({name: z.string()}).parse({});
  return new Response("unreachable");
});
app.get("/boom", () => {
  throw new Error("database exploded");
});

describe("errorHandler", () => {
  it("answers a malformed JSON body with 400 INVALID_JSON, not 401 (401 signs the app out)", async () => {
    const res = await app.request("/json", {method: "POST", body: "{not json", headers: {"Content-Type": "application/json"}});
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.reason).toBe("INVALID_JSON");
  });

  it("answers an invalid ObjectId with 400 INVALID_ID instead of 500", async () => {
    const res = await app.request("/id/not-an-object-id");
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.reason).toBe("INVALID_ID");
  });

  it("maps AppError to its status and exposes the machine reason", async () => {
    const res = await app.request("/app-error");
    expect(res.status).toBe(409);
    const body: any = await res.json();
    expect(body.error.code).toBe(409);
    expect(body.error.reason).toBe("PHONE_NUMBER_ALREADY_EXISTS");
  });

  it("maps zod errors to 400 VALIDATION_ERROR with issues", async () => {
    const res = await app.request("/zod");
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.details.length).toBeGreaterThan(0);
  });

  it("hides unexpected error messages outside development", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res = await app.request("/boom");
      expect(res.status).toBe(500);
      const body: any = await res.json();
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body.error.details).toBeUndefined();
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

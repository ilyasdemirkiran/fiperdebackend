import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { Env } from "@/types/hono";
import { pendingKeyCount, runExclusive, serializeCompanyWrites, serializeWrites } from "./serialize-writes";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Kaydı okuyup bekleyip geri yazan uç: sıra olmazsa eşzamanlı eklemeler birbirini siler */
function createApp(serialized: boolean) {
  const store: Record<string, number[]> = {};
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("user", { companyId: c.req.header("x-company") ?? "c1" } as any);
    await next();
  });
  if (serialized) app.use("/:id/*", serializeWrites("quote", "id"));
  app.post("/:id/items", async (c) => {
    const { value } = await c.req.json();
    const key = `${c.get("user").companyId}/${c.req.param("id")}`;
    const items = store[key] ?? [];
    await tick();
    if (value < 0) throw new Error("boom");
    store[key] = [...items, value];
    return c.json({ ok: true });
  });
  app.onError((_e, c) => c.text("error", 500));
  const post = (id: string, value: number) =>
    app.request(`/${id}/items`, { method: "POST", body: JSON.stringify({ value }) });
  return { store, post };
}

describe("serializeWrites", () => {
  it("loses concurrent writes without serialization (documents the bug)", async () => {
    const { store, post } = createApp(false);
    await Promise.all([1, 2, 3, 4].map((v) => post("q1", v)));
    expect(store["c1/q1"]).toHaveLength(1);
  });

  it("keeps every concurrent write to the same record, in order", async () => {
    const { store, post } = createApp(true);
    await Promise.all([1, 2, 3, 4].map((v) => post("q1", v)));
    expect(store["c1/q1"]).toEqual([1, 2, 3, 4]);
  });

  it("continues after a failed request and leaves no keys behind", async () => {
    const { store, post } = createApp(true);
    const responses = await Promise.all([1, -1, 3].map((v) => post("q1", v)));
    expect(responses.map((r) => r.status)).toEqual([200, 500, 200]);
    expect(store["c1/q1"]).toEqual([1, 3]);
    expect(pendingKeyCount()).toBe(0);
  });

  it("keeps writes that reach the same company record through different ids", async () => {
    const days: Record<string, string[]> = {};
    const app = new Hono<Env>();
    app.use("*", async (c, next) => {
      c.set("user", { companyId: c.req.header("x-company") ?? "c1" } as any);
      await next();
    });
    app.use("*", serializeCompanyWrites("schedule"));
    app.post("/tasks/:id", async (c) => {
      const company = c.get("user").companyId!;
      const tasks = days[company] ?? [];
      await tick();
      days[company] = [...tasks, c.req.param("id")];
      return c.json({ ok: true });
    });
    const post = (id: string, company: string) =>
      app.request(`/tasks/${id}`, { method: "POST", headers: { "x-company": company }, body: "{}" });

    await Promise.all([post("a", "c1"), post("b", "c1"), post("x", "c2"), post("c", "c1")]);
    expect(days).toEqual({ c1: ["a", "b", "c"], c2: ["x"] });
    expect(pendingKeyCount()).toBe(0);
  });

  it("does not make different records wait for each other", async () => {
    let release!: () => void;
    const blocked = runExclusive("a", () => new Promise<void>((resolve) => (release = resolve)));
    expect(await runExclusive("b", async () => "done")).toBe("done");
    release();
    await blocked;
  });
});

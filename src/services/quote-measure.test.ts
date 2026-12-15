import { describe, expect, test } from "bun:test";
import { quoteItemMeasureSchema } from "@/types/quotes/quote";
import { measureQuantity } from "./quote-measure";

describe("measureQuantity", () => {
  test("m2 keeps the exact area without rounding", () => {
    expect(measureQuantity({ unit: "m2", width: 247.5, height: 261.3, count: 1 })).toBe(6.467175);
    expect(measureQuantity({ unit: "m2", width: 250, height: 260, count: 2 })).toBe(13);
  });

  test("pleat returns metres of fabric", () => {
    expect(measureQuantity({ unit: "pleat", width: 247.5, pleat: 2.5, count: 1 })).toBe(6.1875);
    expect(measureQuantity({ unit: "pleat", width: 320, pleat: 2, count: 1 })).toBe(6.4);
  });

  test("pleat adds the seam allowance once to the pleated width", () => {
    expect(measureQuantity({ unit: "pleat", width: 300, pleat: 2.5, seam: 20, count: 1 })).toBe(7.7);
    expect(measureQuantity({ unit: "pleat", width: 300, pleat: 2.5, seam: 0, count: 1 })).toBe(7.5);
  });

  test("the seam allowance is optional and bounded", () => {
    const measure = { unit: "pleat", width: 300, pleat: 2.5, count: 1 };
    expect(quoteItemMeasureSchema.safeParse(measure).success).toBe(true);
    expect(quoteItemMeasureSchema.parse({ ...measure, seam: 20 })).toEqual({ ...measure, seam: 20 } as any);
    expect(quoteItemMeasureSchema.safeParse({ ...measure, seam: -1 }).success).toBe(false);
    expect(quoteItemMeasureSchema.safeParse({ ...measure, seam: 1001 }).success).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import { quoteItemMeasureSchema } from "@/types/quotes/quote";
import { measureQuantity } from "./quote-measure";

describe("measureQuantity", () => {
  test("m2 keeps the exact area without rounding", () => {
    expect(measureQuantity({ unit: "m2", width: 247.5, height: 261.3, count: 1 })).toBe(6.467175);
    expect(measureQuantity({ unit: "m2", width: 250, height: 260, count: 2 })).toBe(13);
  });

  test("raises each short side to the minimum on its own", () => {
    const minSize = { width: 100, height: 200 };
    const m2 = (width: number, height: number, count = 1) => measureQuantity({ unit: "m2", width, height, count }, minSize);
    expect(m2(80, 260)).toBe(2.6);
    expect(m2(150, 120)).toBe(3);
    expect(m2(80, 150)).toBe(2);
    expect(m2(80, 150, 3)).toBe(6);
    // Sınırda ve üstünde ölçü olduğu gibi kalır
    expect(m2(100, 200)).toBe(2);
    expect(m2(247.5, 261.3)).toBe(6.467175);
  });

  test("an area minimum raises only the total, per blind, the way venetian and pleated blinds are sold", () => {
    const m2 = (width: number, height: number, count = 1) => measureQuantity({ unit: "m2", width, height, count }, { area: 1 });
    expect(m2(50, 60)).toBe(1);
    expect(m2(50, 300)).toBe(1.5);
    expect(m2(200, 60)).toBe(1.2);
    expect(m2(50, 60, 3)).toBe(3);
    // Kenarlar önce tamamlanır, alan sınırı ardından
    expect(measureQuantity({ unit: "m2", width: 80, height: 100, count: 1 }, { width: 100, area: 1.5 })).toBe(1.5);
    expect(measureQuantity({ unit: "m2", width: 80, height: 200, count: 1 }, { width: 100, area: 1.5 })).toBe(2);
  });

  test("a minimum on one side leaves the other alone and never touches metres", () => {
    expect(measureQuantity({ unit: "m2", width: 50, height: 60, count: 1 }, { width: 100 })).toBe(0.6);
    expect(measureQuantity({ unit: "pleat", width: 50, pleat: 2, count: 1 }, { width: 100, height: 200, area: 5 })).toBe(1);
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

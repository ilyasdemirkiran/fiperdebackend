import { describe, expect, test } from "bun:test";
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
});

import {describe, expect, it} from "bun:test";
import {companyNameInputSchema} from "./company";

describe("companyNameInputSchema", () => {
  it("trims the name", () => {
    expect(companyNameInputSchema.parse("  Yıldız Perde ")).toBe("Yıldız Perde");
  });

  it("accepts 2 to 120 characters", () => {
    expect(companyNameInputSchema.safeParse("AB").success).toBe(true);
    expect(companyNameInputSchema.safeParse("a".repeat(120)).success).toBe(true);
  });

  it("rejects blank, one-letter and too long names", () => {
    for (const name of ["", "   ", " A ", "a".repeat(121)]) {
      expect(companyNameInputSchema.safeParse(name).success).toBe(false);
    }
  });
});

import {describe, expect, it} from "bun:test";
import {vendorInputSchema} from "@/types/vendor/vendor";

describe("vendorInputSchema", () => {
  it("accepts a name-only vendor and turns blank optional fields into undefined", () => {
    const result = vendorInputSchema.parse({name: "  RENS  ", phone: "", city: " ", district: "", address: "", description: ""});
    expect(result).toEqual({
      name: "RENS", phone: undefined, city: undefined, district: undefined, address: undefined, description: undefined,
    });
  });

  it("accepts a valid phone number in any common format", () => {
    for (const phone of ["0532 999 88 77", "+905329998877", "532 999 8877"]) {
      expect(vendorInputSchema.parse({name: "RENS", phone}).phone).toBe(phone);
    }
  });

  it("rejects an invalid phone number", () => {
    for (const phone of ["123", "abcdefghijk", "+90 53264534943"]) {
      expect(vendorInputSchema.safeParse({name: "RENS", phone}).success).toBe(false);
    }
  });

  it("rejects a missing or too short name", () => {
    expect(vendorInputSchema.safeParse({}).success).toBe(false);
    expect(vendorInputSchema.safeParse({name: " A "}).success).toBe(false);
  });

  it("keeps a description, drops a blank one and rejects one over 2000 characters", () => {
    expect(vendorInputSchema.parse({name: "RENS", description: "Diğer GSM: 0532 999 88 77"}).description)
      .toBe("Diğer GSM: 0532 999 88 77");
    expect(vendorInputSchema.parse({name: "RENS", description: "  "}).description).toBeUndefined();
    expect(vendorInputSchema.safeParse({name: "RENS", description: "x".repeat(2001)}).success).toBe(false);
  });

  it("does not add a description key to an update that leaves it out", () => {
    expect("description" in vendorInputSchema.partial().parse({name: "RENS"})).toBe(false);
  });

  it("keeps partial updates partial", () => {
    expect(vendorInputSchema.partial().parse({phone: "0532 999 88 77"})).toEqual({phone: "0532 999 88 77"});
  });
});

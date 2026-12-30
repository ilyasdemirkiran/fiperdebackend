import {describe, expect, it} from "bun:test";
import {vendorInputSchema} from "@/types/vendor/vendor";

describe("vendorInputSchema", () => {
  it("accepts a name-only vendor and turns blank optional fields into undefined", () => {
    const result = vendorInputSchema.parse({name: "  ÖRNEK KUMAŞ  ", phone: "", city: " ", district: "", address: "", description: ""});
    expect(result).toEqual({
      name: "ÖRNEK KUMAŞ", phone: undefined, city: undefined, district: undefined, address: undefined, description: undefined,
    });
  });

  it("stores a valid phone number as E.164 whatever the input format", () => {
    for (const phone of ["0532 999 88 77", "+905329998877", "532 999 8877", "+90 (532) 999-88-77"]) {
      expect(vendorInputSchema.parse({name: "ÖRNEK KUMAŞ", phone}).phone).toBe("+905329998877");
    }
    expect(vendorInputSchema.parse({name: "ÖRNEK KUMAŞ", phone: "+44 7911 123456"}).phone).toBe("+447911123456");
  });

  it("rejects an invalid phone number", () => {
    for (const phone of ["123", "abcdefghijk", "+90 53264534943"]) {
      expect(vendorInputSchema.safeParse({name: "ÖRNEK KUMAŞ", phone}).success).toBe(false);
    }
  });

  it("rejects a missing or too short name", () => {
    expect(vendorInputSchema.safeParse({}).success).toBe(false);
    expect(vendorInputSchema.safeParse({name: " A "}).success).toBe(false);
    expect(vendorInputSchema.safeParse({name: "     "}).success).toBe(false);
    expect(vendorInputSchema.safeParse({name: "x".repeat(101)}).success).toBe(false);
  });

  it("keeps a description, drops a blank one and rejects one over 2000 characters", () => {
    expect(vendorInputSchema.parse({name: "ÖRNEK KUMAŞ", description: "Diğer GSM: 0532 999 88 77"}).description)
      .toBe("Diğer GSM: 0532 999 88 77");
    expect(vendorInputSchema.parse({name: "ÖRNEK KUMAŞ", description: "  "}).description).toBeUndefined();
    expect(vendorInputSchema.safeParse({name: "ÖRNEK KUMAŞ", description: "x".repeat(2001)}).success).toBe(false);
  });

  it("does not add a description key to an update that leaves it out", () => {
    expect("description" in vendorInputSchema.partial().parse({name: "ÖRNEK KUMAŞ"})).toBe(false);
  });

  it("keeps partial updates partial", () => {
    expect(vendorInputSchema.partial().parse({phone: "0532 999 88 77"})).toEqual({phone: "+905329998877"});
  });
});

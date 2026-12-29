import {describe, expect, it} from "bun:test";
import {applyPriceRule, productsBelowZero} from "@/services/supplier-price";
import {priceRuleSchema, type PriceRule} from "@/types/supplier/supplier_link";

const percent = (direction: "increase" | "discount", value: number): PriceRule => ({type: "percent", direction, value});
const amount = (direction: "increase" | "discount", amounts: {TRY?: number; USD?: number; EUR?: number}): PriceRule => ({
  type: "amount",
  direction,
  amounts,
});

describe("applyPriceRule", () => {
  it("applies the dealer's rule to the list price", () => {
    expect(applyPriceRule(10, "TRY", amount("increase", {TRY: 2}))).toBe(12);
    expect(applyPriceRule(10, "TRY", percent("increase", 15))).toBe(11.5);
    expect(applyPriceRule(10, "TRY", percent("discount", 10))).toBe(9);
    expect(applyPriceRule(10, "TRY", {type: "none"})).toBe(10);
  });

  it("rounds to the nearest kuruş, half up", () => {
    expect(applyPriceRule(9.99, "TRY", percent("increase", 15))).toBe(11.49);
    expect(applyPriceRule(10.1, "TRY", percent("increase", 5))).toBe(10.61); // 10,605
    expect(applyPriceRule(1.15, "TRY", percent("discount", 50))).toBe(0.58); // 0,575
  });

  it("leaves the currencies without an amount at the list price", () => {
    expect(applyPriceRule(10, "USD", amount("increase", {TRY: 2}))).toBe(10);
  });

  it("finds the products that would fall to zero or below", () => {
    const products = [{price: 2, currency: "TRY" as const}, {price: 3, currency: "TRY" as const}, {price: 1, currency: "EUR" as const}];
    expect(productsBelowZero(products, amount("discount", {TRY: 2}))).toEqual([products[0]!]);
    expect(productsBelowZero([{price: 0.01, currency: "TRY"}], percent("discount", 99))).toHaveLength(1);
  });
});

describe("priceRuleSchema", () => {
  const isValid = (rule: unknown) => priceRuleSchema.safeParse(rule).success;

  it("accepts the allowed range only", () => {
    expect(isValid(percent("increase", 500))).toBe(true);
    expect(isValid(percent("increase", 500.01))).toBe(false);
    expect(isValid(percent("discount", 99))).toBe(true);
    expect(isValid(percent("discount", 99.5))).toBe(false);
    expect(isValid(percent("increase", 0))).toBe(false);
    expect(isValid(percent("increase", -5))).toBe(false);
    expect(isValid(percent("increase", 1.15))).toBe(true);
    expect(isValid(percent("increase", 1.155))).toBe(false);
  });

  it("needs at least one amount", () => {
    expect(isValid(amount("discount", {}))).toBe(false);
    expect(isValid(amount("discount", {EUR: 0}))).toBe(false);
    expect(isValid(amount("increase", {USD: 0.5}))).toBe(true);
  });
});

import { describe, expect, it } from "bun:test";
import { computeQuoteSummary } from "@/services/quote-summary";
import type { QuoteRoom } from "@/types/quotes/quote";

const item = (totalPrice: number, vatRate?: number | null): any => ({
  id: "i",
  name: "x",
  publicName: "",
  quantity: 1,
  unitPrice: totalPrice,
  originalCurrency: "USD",
  convertedUnitPrice: totalPrice,
  discountAmount: 0,
  totalPrice,
  vatRate,
});

const room = (...items: any[]): QuoteRoom => ({ id: "r", name: "Salon", items, total: 0 } as QuoteRoom);

describe("computeQuoteSummary", () => {
  it("returns plain totals without discount or VAT", () => {
    const s = computeQuoteSummary([room(item(100), item(50))], 0);
    expect(s).toEqual({
      discountPercent: 0,
      total: 150,
      vatBeforeDiscount: 0,
      totalBeforeDiscount: 150,
      cartDiscountAmount: 0,
      totalWithVat: 150,
      discountAmount: 0,
      totalAfterDiscount: 150,
      totalVat: 0,
    });
  });

  it("applies the cart discount to the total including VAT", () => {
    // 1000 (KDV %20) + 500 (KDV yok), %10 teklif indirimi
    const s = computeQuoteSummary([room(item(1000, 20), item(500))], 10);
    expect(s.total).toBe(1500);
    expect(s.vatBeforeDiscount).toBe(200);
    expect(s.totalBeforeDiscount).toBe(1700);
    expect(s.cartDiscountAmount).toBe(170);
    expect(s.discountAmount).toBe(150);
    expect(s.totalAfterDiscount).toBe(1350);
    // KDV matrahı 1000 * 0.9 = 900 → 180
    expect(s.totalVat).toBe(180);
    expect(s.totalWithVat).toBe(1530);
  });

  it("matches the QT-2026-0001 example (amount discount stored as percent)", () => {
    const s = computeQuoteSummary(
      [room(item(1500), item(14.739088652670429), item(2.947817730534086, 10))],
      32.9448042749178
    );
    expect(s.total).toBe(1517.69);
    expect(s.totalAfterDiscount).toBe(1017.69);
    expect(s.discountAmount).toBe(500);
    expect(s.totalVat).toBe(0.19);
    expect(s.totalWithVat).toBe(1017.88);
    // Gösterilen sayılar kendi içinde toplanabilir olmalı
    expect(Math.round((s.total - s.discountAmount) * 100) / 100).toBe(s.totalAfterDiscount);
    expect(Math.round((s.totalAfterDiscount + s.totalVat) * 100) / 100).toBe(s.totalWithVat);
  });

  it("keeps a fixed amount when the total changes and never goes below zero", () => {
    const small = computeQuoteSummary([room(item(1000, 20))], 0, 100);
    expect(small).toMatchObject({ cartDiscountAmount: 100, totalWithVat: 1100 });
    const grown = computeQuoteSummary([room(item(1000, 20), item(5000, 20))], small.discountPercent, 100);
    expect(grown).toMatchObject({ cartDiscountAmount: 100, totalWithVat: 7100 });
    expect(grown.discountPercent).toBeCloseTo((100 / 7200) * 100, 8);
    expect(computeQuoteSummary([room(item(50))], 0, 100)).toMatchObject({ cartDiscountAmount: 50, totalWithVat: 0, discountPercent: 100 });
    expect(computeQuoteSummary([], 0, 100)).toMatchObject({ cartDiscountAmount: 0, totalWithVat: 0, discountPercent: 0 });
  });

  it("deducts exactly the entered amount from the total including VAT", () => {
    const rooms = [room(item(1000, 20), item(333.33, 10), item(77.77))];
    const gross = computeQuoteSummary(rooms, 0).totalBeforeDiscount;
    expect(gross).toBe(1644.43);
    for (const amount of [0.01, 44.43, 200, 500, 1234.56, 1644.43]) {
      const s = computeQuoteSummary(rooms, (amount / gross) * 100);
      expect(s.cartDiscountAmount).toBe(amount);
      expect(s.totalWithVat).toBe(Math.round((gross - amount) * 100) / 100);
      expect(Math.round((s.totalAfterDiscount + s.totalVat) * 100) / 100).toBe(s.totalWithVat);
    }
  });

  it("shows no VAT when no item has VAT, whatever the discount", () => {
    const s = computeQuoteSummary([room(item(14.739088652670429), item(33.335))], 33.33);
    expect(s.totalVat).toBe(0);
    expect(s.cartDiscountAmount).toBe(s.discountAmount);
  });

  it("treats VAT rate 0 as valid and ignores missing VAT", () => {
    const s = computeQuoteSummary([room(item(100, 0), item(100, null))], 0);
    expect(s.totalVat).toBe(0);
    expect(s.totalWithVat).toBe(200);
  });
});

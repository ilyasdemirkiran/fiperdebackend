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
    expect(s).toEqual({ total: 150, discountAmount: 0, totalAfterDiscount: 150, totalVat: 0, totalWithVat: 150 });
  });

  it("calculates VAT on the discounted amount and the payable grand total", () => {
    // 1000 (KDV %20) + 500 (KDV yok), %10 teklif indirimi
    const s = computeQuoteSummary([room(item(1000, 20), item(500))], 10);
    expect(s.total).toBe(1500);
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
    expect(s.totalVat).toBe(0.2);
    expect(s.totalWithVat).toBe(1017.89);
    // Gösterilen sayılar kendi içinde toplanabilir olmalı
    expect(Math.round((s.total - s.discountAmount) * 100) / 100).toBe(s.totalAfterDiscount);
    expect(Math.round((s.totalAfterDiscount + s.totalVat) * 100) / 100).toBe(s.totalWithVat);
  });

  it("treats VAT rate 0 as valid and ignores missing VAT", () => {
    const s = computeQuoteSummary([room(item(100, 0), item(100, null))], 0);
    expect(s.totalVat).toBe(0);
    expect(s.totalWithVat).toBe(200);
  });
});

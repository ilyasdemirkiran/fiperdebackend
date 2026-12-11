import { describe, expect, it, mock, beforeEach, spyOn } from "bun:test";
import { CurrencyService } from "./currency.service";

describe("CurrencyService Unit Tests", () => {
  let currencyService: CurrencyService;

  beforeEach(() => {
    currencyService = new CurrencyService();
  });

  it("should fetch and parse TCMB XML rates properly", async () => {
    const mockXml = `<?xml version="1.0" encoding="UTF-8"?>
    <Tarih_Date Tarih="15.10.2026" Date="10/15/2026" Bulten_No="2026/190">
      <Currency CrossOrder="0" Kod="USD" CurrencyCode="USD">
        <Unit>1</Unit>
        <Isim>ABD DOLARI</Isim>
        <CurrencyName>US DOLLAR</CurrencyName>
        <ForexBuying>34.2500</ForexBuying>
        <ForexSelling>34.3116</ForexSelling>
      </Currency>
      <Currency CrossOrder="1" Kod="EUR" CurrencyCode="EUR">
        <Unit>1</Unit>
        <Isim>EURO</Isim>
        <CurrencyName>EURO</CurrencyName>
        <ForexBuying>37.1500</ForexBuying>
        <ForexSelling>37.2170</ForexSelling>
      </Currency>
    </Tarih_Date>`;

    spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(mockXml),
    } as any);

    const result = await currencyService.getCurrencyRates();

    expect(result.Tarih_Date["@_Date"]).toBe("10/15/2026");
    expect(result.Tarih_Date.Currency.length).toBe(2);
    expect(result.Tarih_Date.Currency[0]!["@_CurrencyCode"]).toBe("USD");
    expect(result.Tarih_Date.Currency[0]!.ForexBuying).toBe(34.25);
    expect(result.Tarih_Date.Currency[1]!["@_CurrencyCode"]).toBe("EUR");
    expect(result.Tarih_Date.Currency[1]!.ForexSelling).toBe(37.217);
  });

  const xml = (usd: string) => `<Tarih_Date Date="10/15/2026"><Currency CurrencyCode="USD"><Unit>1</Unit><ForexSelling>${usd}</ForexSelling></Currency><Currency CurrencyCode="EUR"><Unit>1</Unit><ForexSelling>37</ForexSelling></Currency></Tarih_Date>`;

  it("caches rates and shares one fetch between concurrent calls", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue({ok: true, text: () => Promise.resolve(xml("34"))} as any);
    fetchSpy.mockClear();

    const [a, b] = await Promise.all([currencyService.getCurrencyRates(), currencyService.getCurrencyRates()]);
    await currencyService.getCurrencyRates();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("returns stale rates immediately and refreshes in the background", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue({ok: true, text: () => Promise.resolve(xml("34"))} as any);
    await currencyService.getCurrencyRates();
    (currencyService as any).fetchedAt = 0;

    fetchSpy.mockResolvedValue({ok: true, text: () => Promise.resolve(xml("35"))} as any);
    const stale = await currencyService.getCurrencyRates();
    expect(stale.Tarih_Date.Currency[0]!.ForexSelling).toBe(34);

    await (currencyService as any).inFlight;
    const fresh = await currencyService.getCurrencyRates();
    expect(fresh.Tarih_Date.Currency[0]!.ForexSelling).toBe(35);
  });

  it("keeps the last rates when TCMB fails", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue({ok: true, text: () => Promise.resolve(xml("34"))} as any);
    await currencyService.getCurrencyRates();
    (currencyService as any).fetchedAt = 0;

    fetchSpy.mockResolvedValue({ok: false, status: 503, text: () => Promise.resolve("")} as any);
    await currencyService.getCurrencyRates();
    await (currencyService as any).inFlight?.catch(() => {});

    const result = await currencyService.getCurrencyRates();
    expect(result.Tarih_Date.Currency[0]!.ForexSelling).toBe(34);
  });
});

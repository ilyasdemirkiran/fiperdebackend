import { describe, expect, it, mock, beforeEach, spyOn } from "bun:test";
import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { TCMB_INTERMEDIATE_CA } from "@/config/tcmb-ca";
import type { CurrencyRateRepository } from "@/repositories/currency-rate.repository";
import { CurrencyService } from "./currency.service";

describe("CurrencyService Unit Tests", () => {
  let currencyService: CurrencyService;
  let mockRepo: { findLatest: ReturnType<typeof mock>; saveLatest: ReturnType<typeof mock> };

  beforeEach(() => {
    mockRepo = {
      findLatest: mock(() => Promise.resolve(null)),
      saveLatest: mock(() => Promise.resolve()),
    };
    currencyService = new CurrencyService(mockRepo as unknown as CurrencyRateRepository);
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

  const stored = (usd: number) => ({
    _id: "tcmb",
    rates: { Tarih_Date: { "@_Tarih": "14.10.2026", Currency: [{ "@_CurrencyCode": "USD", Unit: 1, ForexSelling: usd }] } },
    fetchedAt: new Date("2026-10-14T13:00:00Z"),
  });

  it("saves every successful fetch, and only those", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue({ok: true, text: () => Promise.resolve(xml("34"))} as any);
    const rates = await currencyService.getCurrencyRates();
    expect(mockRepo.saveLatest).toHaveBeenCalledTimes(1);
    expect(mockRepo.saveLatest).toHaveBeenCalledWith(rates);
    expect(mockRepo.findLatest).not.toHaveBeenCalled();

    (currencyService as any).fetchedAt = 0;
    fetchSpy.mockResolvedValue({ok: false, status: 503, text: () => Promise.resolve("")} as any);
    await currencyService.getCurrencyRates();
    await (currencyService as any).inFlight?.catch(() => {});
    expect(mockRepo.saveLatest).toHaveBeenCalledTimes(1);
  });

  it("still returns the rates when they cannot be saved", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue({ok: true, text: () => Promise.resolve(xml("34"))} as any);
    mockRepo.saveLatest.mockImplementation(() => Promise.reject(new Error("db down")));

    const result = await currencyService.getCurrencyRates();
    expect(result.Tarih_Date.Currency[0]!.ForexSelling).toBe(34);
  });

  it("after a restart falls back to the saved rates when TCMB fails, then recovers", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("UNABLE_TO_VERIFY_LEAF_SIGNATURE"));
    mockRepo.findLatest.mockImplementation(() => Promise.resolve(stored(33)));

    const fallback = await currencyService.getCurrencyRates();
    expect(fallback.Tarih_Date.Currency[0]!.ForexSelling).toBe(33);

    fetchSpy.mockResolvedValue({ok: true, text: () => Promise.resolve(xml("35"))} as any);
    await currencyService.getCurrencyRates(); // eski kuru döner, TCMB'yi arka planda yeniden dener
    await (currencyService as any).inFlight;
    const fresh = await currencyService.getCurrencyRates();
    expect(fresh.Tarih_Date.Currency[0]!.ForexSelling).toBe(35);
    expect(mockRepo.findLatest).toHaveBeenCalledTimes(1);
  });

  it("reports the TCMB error when nothing usable is saved", async () => {
    spyOn(globalThis, "fetch").mockRejectedValue(new Error("TCMB down"));
    await expect(currencyService.getCurrencyRates()).rejects.toThrow("TCMB down");

    mockRepo.findLatest.mockImplementation(() => Promise.resolve({ _id: "tcmb", rates: {}, fetchedAt: new Date() }));
    await expect(currencyService.getCurrencyRates()).rejects.toThrow("TCMB down");

    mockRepo.findLatest.mockImplementation(() => Promise.reject(new Error("db down")));
    await expect(currencyService.getCurrencyRates()).rejects.toThrow("TCMB down");
  });

  it("gives TCMB's missing intermediate certificate next to the root ones, with verification on", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue({ok: true, text: () => Promise.resolve(xml("34"))} as any);
    fetchSpy.mockClear();
    await currencyService.getCurrencyRates();

    const tls = (fetchSpy.mock.calls[0]![1] as any).tls;
    expect(tls.ca).toContain(TCMB_INTERMEDIATE_CA);
    expect(tls.ca).toContain(rootCertificates[0]);
    expect(tls.rejectUnauthorized).toBeUndefined();
  });

  it("ships an intermediate certificate that is signed by a trusted root", () => {
    const intermediate = new X509Certificate(TCMB_INTERMEDIATE_CA);
    const issuer = rootCertificates.map((pem) => new X509Certificate(pem)).find((root) => root.subject === intermediate.issuer);

    expect(intermediate.subject).toContain("GeoTrust EV RSA CA G2");
    expect(issuer).toBeDefined();
    expect(intermediate.verify(issuer!.publicKey)).toBe(true);
  });
});

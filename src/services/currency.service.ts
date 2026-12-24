import {XMLParser} from "fast-xml-parser";
import {TCMB_CA} from "@/config/tcmb-ca";
import type {TCMBXmlResponse} from "@/types/quotes/quote";
import {logger} from "@/utils/logger";

const TCMB_URL = "https://www.tcmb.gov.tr/kurlar/today.xml";
/** TCMB kurları günde bir kez yayınlanır; bu süreden eski kayıt arka planda yenilenir */
const FRESH_MS = 30 * 60 * 1000;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: true,
  trimValues: true,
});

/**
 * TCMB'ye istek ~3 sn sürüyor; her API çağrısında beklememek için kurlar bellekte tutulur.
 * Bayat kayıt hemen döner, yenileme arka planda yapılır (stale-while-revalidate).
 * Yalnızca hiç kayıt yokken (sunucu açılışı) çağıran TCMB'yi bekler; eşzamanlı istekler tek fetch'i paylaşır.
 * TCMB hata verirse eldeki son kayıt kullanılmaya devam eder.
 */
export class CurrencyService {
  private cached: TCMBXmlResponse | null = null;
  private fetchedAt = 0;
  private inFlight: Promise<TCMBXmlResponse> | null = null;

  getCurrencyRates = async (): Promise<TCMBXmlResponse> => {
    if (!this.cached) return this.refresh();
    if (Date.now() - this.fetchedAt > FRESH_MS) {
      this.refresh().catch((error) => logger.warn("TCMB kurları yenilenemedi, eski kur kullanılıyor", {error: String(error)}));
    }
    return this.cached;
  };

  /** Sunucu açılışında çağrılır ki ilk kullanıcı beklemesin */
  warmUp = () => {
    this.refresh().catch((error) => logger.warn("TCMB kurları açılışta alınamadı", {error: String(error)}));
  };

  private refresh(): Promise<TCMBXmlResponse> {
    this.inFlight ??= this.fetchRates()
      .then((data) => {
        this.cached = data;
        this.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async fetchRates(): Promise<TCMBXmlResponse> {
    const response = await fetch(TCMB_URL, {signal: AbortSignal.timeout(15_000), tls: {ca: TCMB_CA}});
    if (response.ok === false) throw new Error(`TCMB HTTP ${response.status}`);
    const rawData: TCMBXmlResponse = parser.parse(await response.text());
    if (!Array.isArray(rawData?.Tarih_Date?.Currency)) throw new Error("TCMB yanıtında kur listesi yok");
    return rawData;
  }
}

export const currencyService = new CurrencyService();

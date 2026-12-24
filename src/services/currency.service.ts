import {XMLParser} from "fast-xml-parser";
import {TCMB_CA} from "@/config/tcmb-ca";
import {CurrencyRateRepository} from "@/repositories/currency-rate.repository";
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
 * TCMB hata verirse eldeki son kayıt kullanılmaya devam eder. Bellek yeniden başlatmada silindiği için
 * her başarılı yanıt veritabanına da yazılır; açılışta TCMB'ye ulaşılamazsa oradaki son kur kullanılır.
 */
export class CurrencyService {
  private cached: TCMBXmlResponse | null = null;
  private fetchedAt = 0;
  private inFlight: Promise<TCMBXmlResponse> | null = null;
  private rateRepo: CurrencyRateRepository;

  constructor(rateRepo?: CurrencyRateRepository) {
    this.rateRepo = rateRepo ?? new CurrencyRateRepository();
  }

  getCurrencyRates = async (): Promise<TCMBXmlResponse> => {
    if (!this.cached) return this.loadInitial();
    if (Date.now() - this.fetchedAt > FRESH_MS) {
      this.refresh().catch((error) => logger.warn("TCMB kurları yenilenemedi, eski kur kullanılıyor", {error: String(error)}));
    }
    return this.cached;
  };

  /** Sunucu açılışında çağrılır ki ilk kullanıcı beklemesin */
  warmUp = () => {
    this.loadInitial().catch((error) => logger.warn("TCMB kurları açılışta alınamadı", {error: String(error)}));
  };

  /** Bellekte kur yokken: önce TCMB, olmazsa veritabanındaki son kur. O da yoksa TCMB hatası çağırana gider. */
  private async loadInitial(): Promise<TCMBXmlResponse> {
    try {
      return await this.refresh();
    } catch (error) {
      const stored = await this.readStored();
      if (!stored) throw error;
      logger.warn("TCMB kurları alınamadı, veritabanındaki son kur kullanılıyor", {
        error: String(error),
        rateDate: stored.Tarih_Date["@_Tarih"],
      });
      // fetchedAt 0 kalır: sonraki istek TCMB'yi arka planda yeniden dener
      this.cached ??= stored;
      return this.cached;
    }
  }

  private async readStored(): Promise<TCMBXmlResponse | null> {
    try {
      const rates = (await this.rateRepo.findLatest())?.rates;
      return Array.isArray(rates?.Tarih_Date?.Currency) ? rates : null;
    } catch (error) {
      logger.warn("Kayıtlı TCMB kurları okunamadı", {error: String(error)});
      return null;
    }
  }

  private refresh(): Promise<TCMBXmlResponse> {
    this.inFlight ??= this.fetchRates()
      .then((data) => {
        this.cached = data;
        this.fetchedAt = Date.now();
        // Yanıtı bekletmez; yazılamazsa kurlar yine bellekten çalışır
        this.rateRepo.saveLatest(data).catch((error) => logger.warn("TCMB kurları kaydedilemedi", {error: String(error)}));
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

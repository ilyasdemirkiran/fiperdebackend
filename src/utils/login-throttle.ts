import {isIPv4, isIPv6} from "node:net";

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** Aynı numara + aynı ağdan izin verilen hatalı deneme */
export const LOGIN_MAX_FAILS_PER_NETWORK = 10;
/** Aynı numaraya bütün ağlardan izin verilen toplam hatalı deneme (IP değiştirerek kaba kuvvete karşı) */
export const LOGIN_MAX_FAILS_PER_PHONE = 50;

/**
 * IP'nin ağı: IPv4'te /24, IPv6'da /64. Tek istemci bu aralıkta adres değiştirebilir
 * (IPv6 gizlilik adresleri, Google/Apple çıkış IP'leri); her adres ayrı hak kazanmasın.
 */
export function networkOf(ip: string): string {
  const v4 = ip.replace(/^::ffff:/i, "");
  if (isIPv4(v4)) {
    return v4.split(".").slice(0, 3).join(".");
  }
  const address = ip.split("%")[0]!;
  if (!isIPv6(address)) {
    return ip;
  }
  const [head = "", tail] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill("0"), ...right]
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":");
}

type Entry = { count: number; firstAt: number };

/**
 * Başarısız giriş sayacı (bellekte, tek süreç). Asıl sınır numara + ağ başınadır: başkasının hatalı
 * denemeleri hesabın sahibini kendi ağında kilitlemez. Numara başına daha yüksek bir toplam sınır da vardır.
 */
export class LoginThrottle {
  private byNetwork = new Map<string, Entry>();
  private byPhone = new Map<string, Entry>();

  isBlocked(phone: string, ip: string, now = Date.now()): boolean {
    return (
      this.count(this.byNetwork, this.key(phone, ip), now) >= LOGIN_MAX_FAILS_PER_NETWORK ||
      this.count(this.byPhone, phone, now) >= LOGIN_MAX_FAILS_PER_PHONE
    );
  }

  recordFailure(phone: string, ip: string, now = Date.now()) {
    this.increment(this.byNetwork, this.key(phone, ip), now);
    this.increment(this.byPhone, phone, now);
  }

  /** Numaranın toplamı silinmez: sahibinin girişi başka ağlardan süren saldırının sayacını sıfırlamasın. */
  recordSuccess(phone: string, ip: string) {
    this.byNetwork.delete(this.key(phone, ip));
  }

  /** Şifre kodla yenilenince: numaranın bütün sayaçları silinir */
  resetPhone(phone: string) {
    this.byPhone.delete(phone);
    for (const key of this.byNetwork.keys()) {
      if (key.startsWith(`${phone}|`)) this.byNetwork.delete(key);
    }
  }

  /** Süresi dolan kayıtları atar (bellek büyümesin) */
  sweep(now = Date.now()) {
    for (const map of [this.byNetwork, this.byPhone]) {
      for (const [key, entry] of map) {
        if (this.expired(entry, now)) map.delete(key);
      }
    }
  }

  clear() {
    this.byNetwork.clear();
    this.byPhone.clear();
  }

  get size() {
    return this.byNetwork.size + this.byPhone.size;
  }

  private key(phone: string, ip: string) {
    return `${phone}|${networkOf(ip)}`;
  }

  private expired(entry: Entry, now: number) {
    return now - entry.firstAt > LOGIN_WINDOW_MS;
  }

  private count(map: Map<string, Entry>, key: string, now: number) {
    const entry = map.get(key);
    return entry && !this.expired(entry, now) ? entry.count : 0;
  }

  private increment(map: Map<string, Entry>, key: string, now: number) {
    const entry = map.get(key);
    if (!entry || this.expired(entry, now)) {
      map.set(key, {count: 1, firstAt: now});
    } else {
      entry.count++;
    }
  }
}

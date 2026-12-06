/**
 * Kullanıcının yüklediği dosyaları API alan adından sunarken güvenli başlıklar.
 * Yüklenen dosyanın türü istemciden gelir: `text/html` ya da `image/svg+xml` olarak yüklenmiş bir dosya
 * satır içi (inline) sunulursa tarayıcı içindeki betiği API alan adında çalıştırır. Yalnızca görüntülenmesi
 * güvenli türler satır içi açılır; diğerleri indirilir ve tarayıcının tür tahmini kapatılır.
 */
const INLINE_SAFE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/heic",
  "image/heif",
  "application/pdf",
  "text/plain",
]);

/** Tarayıcının belge olarak çalıştırabildiği türler: indirilirken bile ham türüyle gönderilmez */
// (Office türleri "openxmlformats" içerir ama belge olarak çalıştırılmaz: eşleşmemeli)
const ACTIVE_CONTENT = /(html|^text\/xml$|^application\/xml$|\+xml$|javascript|ecmascript)/i;

/**
 * SVG <img> içinde güvenlidir ama doğrudan açılınca betik çalıştırabilir. Türü korunur (logo olarak
 * görünsün), doğrudan açılışta CSP sandbox betikleri ve dış istekleri engeller.
 */
const SVG_TYPE = "image/svg+xml";
const SANDBOX_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

export function normalizeMimeType(mimeType: string | undefined | null): string {
  return (mimeType ?? "").split(";")[0]!.trim().toLowerCase();
}

export function isInlineSafeMimeType(mimeType: string | undefined | null): boolean {
  return INLINE_SAFE_TYPES.has(normalizeMimeType(mimeType));
}

export function fileResponseHeaders(
  mimeType: string | undefined | null,
  filename: string | undefined | null,
  disposition: "inline" | "attachment" = "inline",
): Record<string, string> {
  const type = normalizeMimeType(mimeType);
  const isSvg = type === SVG_TYPE;
  const inline = disposition === "inline" && (INLINE_SAFE_TYPES.has(type) || isSvg);
  const contentType = !type || (!isSvg && ACTIVE_CONTENT.test(type)) ? "application/octet-stream" : type;
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
  };
  if (isSvg) {
    headers["Content-Security-Policy"] = SANDBOX_CSP;
  }
  if (filename !== null) {
    headers["Content-Disposition"] = `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename || "file")}`;
  }
  return headers;
}

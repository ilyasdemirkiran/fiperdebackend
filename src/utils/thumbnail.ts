import sharp from "sharp";

/** Galeri ızgarası için küçük resim genişliği (3:4 kart, 2x ekran yoğunluğu). */
export const THUMBNAIL_WIDTH = 480;
export const THUMBNAIL_MIME_TYPE = "image/webp";

export type ThumbnailMaker = (original: Buffer) => Promise<Buffer>;

/**
 * Orijinal görselden küçük WebP üretir. EXIF yönü uygulanır (telefon fotoğrafları yan dönmesin),
 * küçük görseller büyütülmez.
 */
export const makeThumbnail: ThumbnailMaker = (original) =>
  sharp(original, { failOn: "none" })
    .rotate()
    .resize({ width: THUMBNAIL_WIDTH, withoutEnlargement: true })
    .webp({ quality: 72 })
    .toBuffer();

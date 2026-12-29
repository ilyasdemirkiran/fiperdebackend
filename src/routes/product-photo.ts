import type {PhotoSize} from "@/services/product-photo.service";
import {fileResponseHeaders} from "@/utils/file-response";
import {THUMBNAIL_MIME_TYPE} from "@/utils/thumbnail";

export const photoSize = (query: string | undefined): PhotoSize => (query === "thumbnail" ? "thumbnail" : "image");

/** Fotoğrafın içeriği kimliğiyle değişmez; yalnızca kullanıcının kendi önbelleğinde durur */
export const photoResponse = (data: Buffer): Response =>
  new Response(new Uint8Array(data), {
    headers: {...fileResponseHeaders(THUMBNAIL_MIME_TYPE, null), "Cache-Control": "private, max-age=86400"},
  });

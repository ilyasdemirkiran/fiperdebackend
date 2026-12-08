import {createMiddleware} from "hono/factory";
import type {Env} from "@/types/hono";
import {CompanyRepository} from "@/repositories/company.repository";

const companyRepo = new CompanyRepository();

/**
 * Tedarikçi/ürün/belge/fiyat oranı uçlarında başarılı her yazma isteğinden sonra firmanın katalog sürümünü
 * artırır. Uygulama sürümü heartbeat yanıtında görür; değiştiyse listeleri yeniden çeker (polling yok).
 * Kullanıcı iç router'ın authMiddleware'inde atanır: next()'ten sonra okunur.
 */
export const bumpCatalogVersionOnWrite = (repo: Pick<CompanyRepository, "bumpCatalogVersion"> = companyRepo) =>
  createMiddleware<Env>(async (c, next) => {
    await next();
    if (c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS") return;
    if (c.res.status >= 400) return;
    const companyId = c.get("user")?.companyId;
    if (companyId) await repo.bumpCatalogVersion(companyId);
  });

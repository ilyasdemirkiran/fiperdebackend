import { AppError } from "@/middleware/error-handler";
import { isSupplierManaged, type Vendor } from "@/types/vendor/vendor";

/** Bağlı tedarikçinin listesini yalnızca tedarikçi değiştirir: perdeci ürün ekleyemez, başka ürünü oraya taşıyamaz */
export function assertAcceptsProducts(vendor: Pick<Vendor, "supplierLink">): void {
  if (isSupplierManaged(vendor)) {
    throw new AppError(403, "Vendor products are managed by the supplier", "SUPPLIER_MANAGED");
  }
}

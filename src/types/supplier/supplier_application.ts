import type {ObjectId} from "mongodb";
import type {Timestamp} from "firebase-admin/firestore";

export type SupplierApplicationStatus = "pending" | "approved" | "rejected" | "cancelled";

/**
 * Perdecinin, tedarikçi firmanın kurucusunun numarasına yaptığı başvuru (fiperde_core.supplier_applications).
 * Numara okunurken çözülür: tedarikçi sonradan kayıt olursa da başvuruyu görür. Katalog ve fark onayda seçilir;
 * bağlantı (`SupplierLink`) ancak o zaman oluşur.
 */
export interface SupplierApplication {
  _id?: ObjectId;
  supplierPhone: string;
  dealerCompanyId: string;
  /** Başvuran yöneticinin numarası */
  dealerPhone: string;
  /** Aynı adlı tedarikçisi varsa birleştirilsin; başvururken sorulur, tedarikçiye gösterilmez */
  merge?: boolean;
  status: SupplierApplicationStatus;
  /** Bekleyen başvuruda tekillik anahtarı; kapanınca silinir (unique index) */
  openKey?: string;
  createdAt: Timestamp;
  updatedAt?: Timestamp;
}

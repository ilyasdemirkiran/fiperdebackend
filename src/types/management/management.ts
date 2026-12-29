import {z} from "zod";
import type {Company} from "@/types/company/company";
import type {FIUser} from "@/types/user/fi_user";
import type {Vendor} from "@/types/vendor/vendor";
import type {Product} from "@/types/vendor/product/product";
import type {Subscription} from "@/types/subscription/subscription";
import type {CustomerDb} from "@/types/customer/customer";
import type {CustomerImage} from "@/types/customer/image/customer_image";
import type {Sale} from "@/types/customer/sale/sale";
import type {CustomerNoteDb} from "@/types/customer/customer_notes/customer_note";
import type {Quote} from "@/types/quotes/quote";
import type {DayScheduleDb} from "@/types/schedule/schedule";
import type {CompanyNoteDb} from "@/types/company/company_note";
import type {PageVisitDb} from "@/types/management/page_visit";
import type {ApiRequestLogDb} from "@/types/management/api_request_log";

// Company with populated users
export type CompanyWithUsers = Company & {
  users: FIUser[];
  subscription?: Subscription | null;
  /** Yönetim paneli notlarının sayısı (yalnızca liste uç noktasında dolu) */
  notesCount?: number;
};

/** Yönetim paneli "Kullanıcılar" listesi satırı; firmasız kullanıcıda companyName null */
export type ManagementUser = Pick<FIUser, "_id" | "name" | "surname" | "phoneNumber" | "role" | "companyId" | "createdAt"> & {
  companyName: string | null;
  hasPassword: boolean;
};

// Daily activity for a company on a given date
export interface CompanyDailyActivity {
  date: string; // YYYY-MM-DD
  customers: CustomerDb[];
  customerImages: Omit<CustomerImage, "fileId">[];
  sales: Sale[];
  customerNotes: CustomerNoteDb[];
  quotes: Quote[];
  daySchedules: DayScheduleDb[];
  pageVisits?: PageVisitDb[];
  apiRequests?: Omit<ApiRequestLogDb, "expireAt">[];
}

// Full company detail for management panel
export type CompanyDetail = CompanyWithUsers & {
  companyNotes: CompanyNoteDb[];
  dailyActivity: CompanyDailyActivity;
  /** Tedarikçi firmanın bağlı perdeci sayısı; tedarikçi değilse yok */
  activeDealerCount?: number;
};

// Vendor with populated products
/** Master tedarikçinin kopyalandığı firma (yönetim paneli tedarikçi detayı). */
export interface VendorCopy {
  companyId: string;
  companyName: string;
}

export type VendorWithProducts = Vendor & {
  products: Product[];
  copies: VendorCopy[];
  /** Kataloğu yöneten tedarikçi firmanın adı */
  ownerCompanyName?: string;
};

/** Master → firma kopyası senkronunun sonucu. */
export interface VendorSyncResult {
  companyId: string;
  vendorId: string;
  /** Firmada kopya yoktu, yeni oluşturuldu. */
  created: boolean;
  products: { created: number; updated: number; deleted: number };
  documents: { created: number; deleted: number };
}

// Request schemas

export const promoteUserSchema = z.object({
  role: z.enum(["admin", "user"]),
});

/** Firma listesindeki tablo için: seçili gündeki değişiklik sayıları (belgelerin kendisi değil). */
export interface CompanyActivityCounts {
  companyId: string;
  customers: number;
  customerImages: number;
  sales: number;
  customerNotes: number;
  quotes: number;
  schedules: number;
  /** Değişiklik toplamı (ziyaretler hariç) */
  total: number;
  /** O gün uygulamaya giren farklı kullanıcı sayısı (sudo hariç) */
  visitors: number;
  /** O günkü sayfa ziyareti sayısı (sudo hariç) */
  pageVisits: number;
  /** Son ziyaretin zamanı (Unix saniye), ziyaret yoksa null */
  lastVisitAt: number | null;
}

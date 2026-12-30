import {getCoreDatabase, getDatabaseForCompany, getGlobalVendorDatabase} from "@/config/database";
import type {Collection} from "mongodb";
import type {Company} from "@/types/company/company";
import type {FIUser} from "@/types/user/fi_user";
import type {Vendor} from "@/types/vendor/vendor";
import type {Product} from "@/types/vendor/product/product";
import type {ProductPhoto} from "@/types/vendor/product/product_photo";
import type {ProductCategoryDb} from "@/types/vendor/product/product_category";
import type {CompanyInvite} from "@/types/company/company_invite";
import type {SupplierLink} from "@/types/supplier/supplier_link";
import type {SupplierApplication} from "@/types/supplier/supplier_application";
import type {Subscription} from "@/types/subscription/subscription";
import type {VendorDocument} from "@/types/vendor/vendor_document";
import type {VendorPriceRate} from "@/types/vendor/vendor_price_rate";
import type {CompanyNoteDb} from "@/types/company/company_note";
import type {UserCredentials} from "@/types/user/user_credentials";
import type {CurrencyRatesDb} from "@/types/quotes/quote";

export const CORE_COLLECTIONS = {
  companies: "companies",
  companyInvites: "company_invites",
  users: "users",
  userCredentials: "user_credentials",
  subscriptions: "subscriptions",
  companyNotes: "company_notes",
  currencyRates: "currency_rates",
  supplierLinks: "supplier_links",
  supplierApplications: "supplier_applications",

  vendors: {
    vendors: "vendors",
    documents: "vendor_documents",
    price_rates: "vendor_price_rates",
  },
  products: "products",
  productCategories: "product_categories",
  productPhotos: "product_photos",
};

export function getCompaniesCollection(): Collection<Company> {
  return getCoreDatabase().collection<Company>(CORE_COLLECTIONS.companies)
}

export function getCompanyInvitesCollection(): Collection<CompanyInvite> {
  return getCoreDatabase().collection<CompanyInvite>(CORE_COLLECTIONS.companyInvites);
}

export function getUsersCollection(): Collection<FIUser> {
  return getCoreDatabase().collection<FIUser>(CORE_COLLECTIONS.users);
}

export function getUserCredentialsCollection(): Collection<UserCredentials> {
  return getCoreDatabase().collection<UserCredentials>(CORE_COLLECTIONS.userCredentials);
}

export function getSubscriptionCollection(): Collection<Subscription> {
  return getCoreDatabase().collection<Subscription>(CORE_COLLECTIONS.subscriptions);
}

export function getVendorsCollection(): Collection<Vendor> {
  return getGlobalVendorDatabase().collection(CORE_COLLECTIONS.vendors.vendors);
}

export function getCompanyVendorsCollection(companyId: string): Collection<Vendor> {
  return getDatabaseForCompany(companyId).collection<Vendor>(CORE_COLLECTIONS.vendors.vendors);
}

export function getVendorDocumentsCollection(): Collection<VendorDocument> {
  return getGlobalVendorDatabase().collection<VendorDocument>(CORE_COLLECTIONS.vendors.documents);
}

export function getCompanyVendorDocumentsCollection(companyId: string): Collection<VendorDocument> {
  return getDatabaseForCompany(companyId).collection<VendorDocument>(CORE_COLLECTIONS.vendors.documents);
}

export function getVendorPriceRateCollection(companyId: string): Collection<VendorPriceRate> {
  return getDatabaseForCompany(companyId).collection<VendorPriceRate>(CORE_COLLECTIONS.vendors.price_rates);
}

export function getProductsCollection(): Collection<Product> {
  return getGlobalVendorDatabase().collection(CORE_COLLECTIONS.products);
}

export function getCompanyProductsCollection(companyId: string): Collection<Product> {
  return getDatabaseForCompany(companyId).collection<Product>(CORE_COLLECTIONS.products);
}

/** `companyId` yoksa tedarikçi kataloğunun ürün fotoğrafları */
export function getProductPhotosCollection(companyId?: string): Collection<ProductPhoto> {
  const database = companyId ? getDatabaseForCompany(companyId) : getGlobalVendorDatabase();
  return database.collection<ProductPhoto>(CORE_COLLECTIONS.productPhotos);
}

export function getProductCategoriesCollection(companyId: string): Collection<ProductCategoryDb> {
  return getDatabaseForCompany(companyId).collection<ProductCategoryDb>(CORE_COLLECTIONS.productCategories);
}

export function getCompanyNotesCollection(): Collection<CompanyNoteDb> {
  return getCoreDatabase().collection<CompanyNoteDb>(CORE_COLLECTIONS.companyNotes);
}

export function getCurrencyRatesCollection(): Collection<CurrencyRatesDb> {
  return getCoreDatabase().collection<CurrencyRatesDb>(CORE_COLLECTIONS.currencyRates);
}

export function getSupplierLinksCollection(): Collection<SupplierLink> {
  return getCoreDatabase().collection<SupplierLink>(CORE_COLLECTIONS.supplierLinks);
}

export function getSupplierApplicationsCollection(): Collection<SupplierApplication> {
  return getCoreDatabase().collection<SupplierApplication>(CORE_COLLECTIONS.supplierApplications);
}

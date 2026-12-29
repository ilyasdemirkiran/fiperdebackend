import { Db, GridFSBucket, MongoClient, type ObjectId } from "mongodb";
import { getMongoUri } from "./env";
import { AppError } from "@/middleware/error-handler";

/** Tenant veritabanı adı olarak güvenli firma kimliği: boş, "undefined"/"null" ya da özel karakterli değil */
export function isValidCompanyId(companyId: unknown): companyId is string {
  // Firma kimlikleri Mongo ObjectId (24 hex); "null", "undefined", "sudo" gibi değerler ortak bir "fi_x" veritabanı açmasın
  return typeof companyId === "string" && /^[0-9a-f]{24}$/i.test(companyId);
}

let client: MongoClient | null = null;
const dbCache: Map<string, Db> = new Map();
const gridFSCache: Map<string, GridFSBucket> = new Map();

/**
 * Initialize MongoDB client connection (single connection pool for all databases)
 */
export async function connectDatabase() {
  if (client) {
    return client;
  }

  try {
    const uri = getMongoUri();
    console.log("🔌 Connecting to MongoDB...");

    client = new MongoClient(uri, {
      maxPoolSize: 50,
      minPoolSize: 5,
      serverSelectionTimeoutMS: 5000,
    });

    await client.connect();
    console.log("✅ Connected to MongoDB");

    return client;
  } catch (error) {
    console.error("❌ MongoDB connection failed:", error);
    throw error;
  }
}

/**
 * Get database for a specific company
 * Each company has its own database: fi_<companyId>
 */
export function getDatabaseForCompany(companyId: string): Db {
  if (!client) {
    throw new Error("Database not connected. Call connectDatabase() first.");
  }

  // Firmasız çağrı ortak "fi_undefined" veritabanına düşmesin (tenant izolasyonu)
  if (!isValidCompanyId(companyId)) {
    throw new AppError(403, "User does not belong to a company", "COMPANY_REQUIRED");
  }

  const dbName = `fi_${companyId}`;

  // Check cache first
  let db = dbCache.get(dbName);
  if (db) {
    return db;
  }

  // Create new db reference and cache it
  db = client.db(dbName);
  dbCache.set(dbName, db);

  // Schedule index creation (non-blocking)
  const indexing = createIndexesForCompany(db)
    .catch((err) => {
      console.error(`⚠️ Index creation warning for ${dbName}:`, err);
    })
    .finally(() => pendingIndexCreations.delete(indexing));
  pendingIndexCreations.add(indexing);

  return db;
}

/** Arka planda süren tenant index oluşturmaları (script'ler bağlantıyı kapatmadan önce bekler). */
const pendingIndexCreations = new Set<Promise<void>>();

export async function waitForPendingIndexCreations(): Promise<void> {
  await Promise.all(pendingIndexCreations);
}

/**
 * Demo firmadan yeni firmaya kopyalanmayan koleksiyonlar: demo hesabın kendi kullanım/istek kayıtları.
 * Kopyalanırsa yeni firma, yönetim panelinde hiç girmediği günlerde ziyaret ve istek almış görünür.
 */
export const TENANT_COPY_SKIP = new Set(["page_visits", "api_request_logs"]);

/** Tedarikçi firmaya bağlı kayıtlar yeni firmaya geçmez: demo firma üzerinden başka tedarikçi ve fiyatı sızardı */
async function supplierLinkedVendorIds(db: Db): Promise<ObjectId[]> {
  const vendors = await db.collection("vendors").find({ supplierLink: { $exists: true } }, { projection: { _id: 1 } }).toArray();
  return vendors.map((vendor) => vendor._id);
}

/** Tedarikçiye bağlı koleksiyonlarda bağlı tedarikçileri dışarıda bırakan süzgeç */
export function tenantCopyFilter(collName: string, linkedVendorIds: ObjectId[]): Record<string, unknown> {
  if (linkedVendorIds.length === 0) return {};
  if (collName === "vendors") return { _id: { $nin: linkedVendorIds } };
  if (["products", "vendor_documents", "vendor_price_rates"].includes(collName)) return { vendorId: { $nin: linkedVendorIds } };
  return {};
}

/**
 * Copy all collections and documents from source company DB (e.g. Demo company) to target company DB
 */
export async function copyTenantDatabase(sourceCompanyId: string, targetCompanyId: string): Promise<void> {
  if (!client) {
    throw new Error("Database not connected");
  }

  const sourceDb = getDatabaseForCompany(sourceCompanyId);
  const targetDb = getDatabaseForCompany(targetCompanyId);

  const linkedVendorIds = await supplierLinkedVendorIds(sourceDb);

  // List all collections in source DB
  const collections = await sourceDb.listCollections().toArray();

  for (const collInfo of collections) {
    const collName = collInfo.name;

    // Sistem koleksiyonları, view'lar ve demo firmanın kendi kullanım kayıtları kopyalanmaz
    if (collName.startsWith("system.") || collInfo.type === "view" || TENANT_COPY_SKIP.has(collName)) {
      continue;
    }

    const sourceCollection = sourceDb.collection(collName);
    const targetCollection = targetDb.collection(collName);

    const docs = await sourceCollection.find(tenantCopyFilter(collName, linkedVendorIds)).toArray();
    if (docs.length > 0) {
      await targetCollection.insertMany(docs as any);
    }
  }

  // Teklifler firma kimliğini kendi içinde de taşıyor; kopyalar yeni firmaya ait olsun
  await targetDb.collection("quotes").updateMany({}, {$set: {companyId: targetCompanyId}});

  // Ensure standard indexes are created for target DB
  await createIndexesForCompany(targetDb);
}

/**
 * Drop a company's database completely
 * Used when deleting a company
 */
export async function dropCompanyDatabase(companyId: string): Promise<boolean> {
  if (!client) {
    throw new Error("Database not connected");
  }

  // Geçersiz kimlikle "fi_null"/"fi_undefined" gibi ortak bir veritabanına dokunma
  if (!isValidCompanyId(companyId)) {
    throw new AppError(400, "Invalid company id", "INVALID_COMPANY_ID");
  }

  const dbName = `fi_${companyId}`;
  try {
    const db = client.db(dbName);
    await db.dropDatabase();

    // Clear from cache
    dbCache.delete(dbName);

    // Clear GridFS cache for this company
    for (const key of gridFSCache.keys()) {
      if (key.startsWith(`${companyId}_`)) {
        gridFSCache.delete(key);
      }
    }

    console.log(`🗑️ Dropped database: ${dbName}`);
    return true;
  } catch (error) {
    console.error(`❌ Failed to drop database ${dbName}:`, error);
    throw error;
  }
}

/**
 * Get global vendor database (shared across all companies)
 */
export function getGlobalVendorDatabase(): Db {
  if (!client) {
    throw new Error("Database not connected. Call connectDatabase() first.");
  }

  const dbName = "vendors_global";

  // Check cache first
  let db = dbCache.get(dbName);
  if (db) {
    return db;
  }

  // Create new db reference and cache it
  db = client.db(dbName);
  dbCache.set(dbName, db);

  // Schedule index creation (non-blocking)
  createVendorIndexes(db).catch((err) => {
    console.error(`⚠️ Vendor index creation warning:`, err);
  });

  return db;
}

/**
 * Get core database (shared collections like users, companies, invites)
 */
export function getCoreDatabase(): Db {
  if (!client) {
    throw new Error("Database not connected. Call connectDatabase() first.");
  }

  const dbName = "fiperde_core";

  // Check cache first
  let db = dbCache.get(dbName);
  if (db) {
    return db;
  }

  // Create new db reference and cache it
  db = client.db(dbName);
  dbCache.set(dbName, db);

  return db;
}

/**
 * Get GridFS bucket for a specific company's database
 * Used for storing large binary files like images
 */
export function getGridFSBucket(companyId: string, bucketName: string = "images"): GridFSBucket {
  if (!client) {
    throw new Error("Database not connected. Call connectDatabase() first.");
  }

  const cacheKey = `${companyId}_${bucketName}`;

  // Check cache first
  let bucket = gridFSCache.get(cacheKey);
  if (bucket) {
    return bucket;
  }

  // Get or create database for company
  const db = getDatabaseForCompany(companyId);

  // Create new GridFS bucket and cache it
  bucket = new GridFSBucket(db, { bucketName });
  gridFSCache.set(cacheKey, bucket);

  return bucket;
}

/**
 * Create indexes for a company's database
 */
async function createIndexesForCompany(database: Db) {
  const customersCollection = database.collection("customers");
  const labelsCollection = database.collection("labels");
  const customerImagesCollection = database.collection("customer_images");
  const salesCollection = database.collection("sales");

  // Customer indexes
  await customersCollection.createIndex({ status: 1 });
  await customersCollection.createIndex({ createdAt: -1 });
  await customersCollection.createIndex({ name: 1, surname: 1 });

  // Label indexes
  await labelsCollection.createIndex({ name: 1 });

  // CustomerImage indexes
  await customerImagesCollection.createIndex({ customerId: 1 });
  await customerImagesCollection.createIndex({ uploadedAt: -1 });

  // Sale indexes
  await salesCollection.createIndex({ customerId: 1 });
  await salesCollection.createIndex({ status: 1 });
  await salesCollection.createIndex({ createdAt: -1 });

  // Vendor indexes (Unique name per company)
  const vendorsCollection = database.collection("vendors");
  try {
    const indexes = await vendorsCollection.indexes();
    const nameIndex = indexes.find((idx) => idx.name === "name_1" || (idx.key && (idx.key as any).name === 1));
    if (nameIndex?.name && !nameIndex.unique) {
      await vendorsCollection.dropIndex(nameIndex.name);
    }
  } catch (e) {
    // collection may be new
  }
  await vendorsCollection.createIndex(
    { name: 1 },
    { unique: true, collation: { locale: "tr", strength: 2 } }
  );

  // Product indexes
  const productsCollection = database.collection("products");
  await productsCollection.createIndex({ vendorId: 1 });
  await productsCollection.createIndex({ name: 1 });
  // Karekod: tedarikçinin ürünü firmada kaynağının kimliğiyle aranır
  await productsCollection.createIndex({ sourceProductId: 1 }, { sparse: true });
  // Ürün başına en fazla 5 fotoğraf bu tekillikle korunur
  await database.collection("product_photos").createIndex({ productId: 1, slot: 1 }, { unique: true });
  // Listeler fotoğraf kimliklerini resimleri okumadan bu indeksten alır
  await database.collection("product_photos").createIndex({ productId: 1, _id: 1 });

  // Vendor document indexes
  const vendorDocumentsCollection = database.collection("vendor_documents");
  await vendorDocumentsCollection.createIndex({ vendorId: 1 });

  // Price rate indexes
  const priceRatesCollection = database.collection("vendor_price_rates");
  await priceRatesCollection.createIndex({ vendorId: 1 }, { unique: true });

  // API istek kayıtları: gün bazlı sorgu + expireAt'te kendiliğinden silinme (TTL)
  const apiRequestLogsCollection = database.collection("api_request_logs");
  await apiRequestLogsCollection.createIndex({ date: 1, "createdAt._seconds": -1 });
  await apiRequestLogsCollection.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 });

  // Sayfa ziyaretleri: firmalar tablosundaki günlük ziyaret özeti ve günlük aktivite gün bazlı sorgular
  const pageVisitsCollection = database.collection("page_visits");
  await pageVisitsCollection.createIndex({ date: 1, "createdAt._seconds": -1 });

  console.log(`✅ Indexes created for ${database.databaseName}`);
}

/**
 * Create indexes for global vendor database
 */
async function createVendorIndexes(database: Db) {
  const vendorsCollection = database.collection("vendors");
  const productsCollection = database.collection("products");
  const attachmentsCollection = database.collection("vendor_attachments");
  const priceRatesCollection = database.collection("vendor_price_rates");

  // Vendor indexes
  await vendorsCollection.createIndex({ name: 1 });

  // Product indexes
  await productsCollection.createIndex({ vendorId: 1 });
  await productsCollection.createIndex({ name: 1 });
  await database.collection("product_photos").createIndex({ productId: 1, slot: 1 }, { unique: true });
  // Listeler fotoğraf kimliklerini resimleri okumadan bu indeksten alır
  await database.collection("product_photos").createIndex({ productId: 1, _id: 1 });

  // Attachment indexes
  await attachmentsCollection.createIndex({ vendorId: 1 });

  // Price rate indexes
  await priceRatesCollection.createIndex({ vendorId: 1 }, { unique: true });

  console.log(`✅ Vendor indexes created for ${database.databaseName}`);
}

/**
 * Get MongoDB client for transaction support
 */
export function getClient(): MongoClient {
  if (!client) {
    throw new Error("Database not connected. Call connectDatabase() first.");
  }
  return client;
}

export async function closeDatabase() {
  if (client) {
    await client.close();
    client = null;
    dbCache.clear();
    console.log("🔌 MongoDB connection closed");
  }
}

// Graceful shutdown
process.on("SIGINT", async () => {
  await closeDatabase();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await closeDatabase();
  process.exit(0);
});

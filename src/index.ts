import { Hono } from "hono";
import { corsMiddleware } from "@/middleware/cors-origins";
import { env } from "@/config/env";
import { connectDatabase } from "@/config/database";
import { initializeFirebase } from "@/config/firebase";
import { UserRepository } from "@/repositories/user.repository";
import { customerRoutes } from "@/routes/customer.routes";
import { labelRoutes } from "@/routes/customer-image-label.routes";
import { customerImageRoutes } from "@/routes/customer-image.routes";
import { saleRoutes } from "@/routes/sale.routes";
import { customerNoteRoutes } from "@/routes/customer-note.routes";
import { vendorRoutes } from "@/routes/vendor.routes";
import { productRoutes } from "@/routes/product.routes";
import { productCategoryRoutes } from "@/routes/product-category.routes";
import { vendorAttachmentRoutes } from "@/routes/vendor-attachment.routes";
import { managementRoutes } from "@/routes/management.routes";
import { errorHandler } from "@/middleware/error-handler";
import { botGuard, rateLimiter } from "@/middleware/security";
import { apiRequestLogger } from "@/middleware/api-request-log";
import { logger, runWithContext } from "@/utils/logger";
import { successResponse } from "@/utils/response";
import { authRoutes } from "@/routes/auth.routes";
import { companyRoutes } from "@/routes/company.routes";
import { supplierApplicationRoutes, supplierInviteRoutes, supplierRoutes } from "@/routes/supplier.routes";
import { SupplierLinkRepository } from "@/repositories/supplier-link.repository";
import { SupplierApplicationRepository } from "@/repositories/supplier-application.repository";
import { SupplierSyncService } from "@/services/supplier-sync.service";
import { vendorPriceRateRoutes } from "@/routes/vendor-price-rate.routes";
import { publicRoutes } from "@/routes/public.routes";
import { quoteRoutes } from "@/routes/quote.routes";
import { currencyService } from "@/services/currency.service";
import { payTRPublicRoutes, payTRRoutes } from "@/routes/payTRRoutes";
import { subscriptionRoutes } from "@/routes/subscription.routes";
import { updateRoutes } from "@/routes/update.routes";
import { scheduleRoutes } from "@/routes/schedule.routes";
import { presenceRoutes } from "@/routes/presence.routes";
import { bumpCatalogVersionOnWrite } from "@/middleware/catalog-version";
import { logger as honoLogger } from "hono/logger";

const app = new Hono();

// Global error handler
app.onError(errorHandler);

// CORS
app.use("/*", corsMiddleware());

// app.use("*", compress());
app.use(honoLogger())

// Security middleware — block bots before they hit logging
app.use("*", botGuard);
app.use("*", rateLimiter);

// Request logging middleware
app.use("*", async (c, next) => {
  return runWithContext(async () => {
    const startTime = Date.now();
    logger.request(c.req.method, c.req.path);

    await next();

    const duration = Date.now() - startTime;
    logger.response(c.req.method, c.req.path, c.res.status, duration);
  });
});

// Firma kullanıcılarının API isteklerini kaydet (yönetim paneli → firma detayı)
app.use("/api/*", apiRequestLogger);

// Health check endpoint
app.get("/health", (c) => {
  return c.json(
    successResponse({
      status: "healthy",
      timestamp: new Date().toISOString(),
      version: "1.0.0",
    })
  );
});

app.get("/", (c) => {
  return c.json(
    successResponse({
      status: "healthy",
      timestamp: new Date().toISOString(),
      version: "1.0.0",
    })
  );
});

// Fallback for /api
app.get("/api", (c) => {
  return c.json(
    successResponse({
      message: "API is running",
    })
  );
});

app.route("/api/update", updateRoutes);

// Mount routes
app.route("/api/public", publicRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/companies", companyRoutes);
app.route("/api/management", managementRoutes);
app.route("/api/customers", customerImageRoutes);
app.route("/api/customers", saleRoutes);
app.route("/api/customers", customerNoteRoutes);
app.route("/api/customers", customerRoutes);
app.route("/api/labels", labelRoutes);

// Katalog yazmaları firmanın katalog sürümünü artırır (uygulama heartbeat'te görüp listeleri yeniler)
for (const path of ["/api/vendors/*", "/api/products/*", "/api/product-categories/*", "/api/vendor-price-rates/*"]) {
  app.use(path, bumpCatalogVersionOnWrite());
}

app.route("/api/vendors", vendorRoutes);
app.route("/api/vendors", vendorAttachmentRoutes);

app.route("/api/products", productRoutes);
app.route("/api/product-categories", productCategoryRoutes);
app.route("/api/vendor-price-rates", vendorPriceRateRoutes);

app.route("/api/supplier", supplierRoutes);
app.route("/api/supplier-invites", supplierInviteRoutes);
app.route("/api/supplier-applications", supplierApplicationRoutes);

app.route("/api/quotes", quoteRoutes);

// In order to get token you need to be logged in
app.route("/api/payTR", payTRRoutes);

// This contains only the endpoints required by payTR callback, so it can be accessed without authentication
app.route("/api/payTRPublic", payTRPublicRoutes);

app.route("/api/subscription", subscriptionRoutes);
app.route("/api/schedules", scheduleRoutes);
app.route("/api/presence", presenceRoutes);

// Initialize services
async function initialize() {
  try {
    logger.info("🚀 Starting Fiperde Backend...");

    // Firebase Admin: yalnızca eski oturumları JWT'ye taşımak için (yapılandırılmamışsa atlanır)
    initializeFirebase();

    // Connect to MongoDB
    await connectDatabase();
    await new UserRepository().ensureIndexes();
    await new SupplierLinkRepository().ensureIndexes();
    await new SupplierApplicationRepository().ensureIndexes();
    await new SupplierSyncService().resumePending();
    currencyService.warmUp();

    logger.info(`✅ Server ready on port ${env.PORT}`);
  } catch (error) {
    logger.error("Failed to initialize server", error);
    process.exit(1);
  }
}

// Start server
await initialize();

export default {
  port: env.PORT,
  fetch: app.fetch,
};

import type {ErrorHandler} from "hono";
import {ZodError} from "zod";
import {logger} from "@/utils/logger";

export class AppError extends Error {
  constructor(
    public statusCode: number,
    public override message: string,
    public code?: string,
    public details?: any
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const errorHandler: ErrorHandler = (error, c) => {
  // Zod validation errors
  if (error instanceof ZodError) {
    logger.warn("Validation error", {errors: error.issues});
    return c.json(
      {
        success: false,
        error: {
          message: "Validation failed",
          code: "VALIDATION_ERROR",
          details: error.issues,
        },
      },
      400
    );
  }

  // Custom application errors
  if (error instanceof AppError) {
    logger.warn("Application error", {code: error.code, message: error.message});
    const status = error.statusCode as 400 | 401 | 403 | 404 | 409 | 429 | 500;
    c.status(status);
    return c.json(
      {
        success: false,
        error: {
          message: error.message,
          code: error.statusCode,
          // Makine tarafından okunacak hata nedeni (ör. PASSWORD_NOT_SET); `code` geriye uyumluluk için sayısal kalır
          reason: error.code,
          details: error.details,
        },
      },
      status
    );
  }

  // Geçersiz kimlik (new ObjectId("abc")): 500 yerine istemci hatası
  if (error?.name === "BSONError") {
    logger.warn("Invalid id", {message: error.message});
    return c.json(
      {
        success: false,
        error: {message: "Invalid id", code: 400, reason: "INVALID_ID"},
      },
      400
    );
  }

  // Bozuk JSON gövdesi: istemci hatası. ("Unrecognized token" mesajı aşağıdaki kimlik dalına düşüp
  // 401 dönerse uygulama oturumu kapatıyordu.)
  if (error instanceof SyntaxError) {
    logger.warn("Invalid JSON body", {message: error.message});
    return c.json(
      {
        success: false,
        error: {message: "Invalid JSON body", code: 400, reason: "INVALID_JSON"},
      },
      400
    );
  }

  // Authentication errors
  if (error.message?.includes("Authentication") || error.message?.includes("token")) {
    logger.error("Authentication error", error);
    c.status(401);
    return c.json(
      {
        success: false,
        error: {message: error.message, code: "AUTH_ERROR"},
      },
      401
    );
  }

  // Generic errors
  logger.error("Unhandled error", error);
  return c.json(
    {
      success: false,
      error: {
        message: "An unexpected error occurred",
        code: "INTERNAL_ERROR",
        details: process.env.NODE_ENV === "development" ? error.message : undefined,
      },
    },
    500
  );
};

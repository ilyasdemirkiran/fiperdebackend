import {Hono} from "hono";
import {AuthService} from "@/services/auth.service";
import {successResponse} from "@/utils/response";
import {z} from "zod";
import type {Env} from "@/types/hono";
import {companyNameInputSchema} from "@/types/company/company";
import {catalogNameInputSchema} from "@/types/vendor/vendor";
import {authMiddleware} from "@/middleware/auth";
import {clientIp} from "@/middleware/security";
import {PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH} from "@/utils/password";

export const authRoutes = new Hono<Env>();
const authService = new AuthService();

const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Şifre en az ${PASSWORD_MIN_LENGTH} karakter olmalıdır`)
  .max(PASSWORD_MAX_LENGTH);
const phoneInputSchema = z.string().min(7).max(25);
const nameSchema = z.string().trim().min(2, "İsim en az 2 karakter olmalıdır").max(60);

// POST /api/auth/register-check — numara kayıtlı mı, bekleyen davet var mı
authRoutes.post("/register-check", async (c) => {
  const {phoneNumber} = z.object({phoneNumber: phoneInputSchema}).parse(await c.req.json());
  return c.json(successResponse(await authService.registerCheck(phoneNumber)));
});

const registerSchema = z.object({
  phoneNumber: phoneInputSchema,
  name: nameSchema,
  surname: nameSchema,
  password: passwordSchema,
  // Boş ad "gönderilmedi" sayılır: davetli numara firmasız kaydolur, davetsiz COMPANY_NAME_REQUIRED alır
  companyName: z.preprocess((v) => (typeof v === "string" && !v.trim() ? undefined : v), companyNameInputSchema.optional()),
  // "Tedarikçiyim": yalnızca firma da kurulurken geçerlidir
  isSupplier: z.boolean().optional(),
  // Perdecilerin gördüğü ad; yalnızca `isSupplier` ile geçerlidir
  catalogName: catalogNameInputSchema,
});

// POST /api/auth/register → { token, user }
authRoutes.post("/register", async (c) => {
  const body = registerSchema.parse(await c.req.json());
  return c.json(successResponse(await authService.register(body)), 201);
});

const loginSchema = z.object({
  phoneNumber: phoneInputSchema,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

// POST /api/auth/login → { token, user }
authRoutes.post("/login", async (c) => {
  const {phoneNumber, password} = loginSchema.parse(await c.req.json());
  return c.json(successResponse(await authService.login(phoneNumber, password, clientIp(c))));
});

// POST /api/auth/legacy/exchange — cihazda kalan eski Firebase oturumunu JWT'ye çevirir
authRoutes.post("/legacy/exchange", async (c) => {
  const {firebaseToken} = z.object({firebaseToken: z.string().min(1)}).parse(await c.req.json());
  return c.json(successResponse(await authService.exchangeLegacyFirebaseToken(firebaseToken)));
});

const resetSchema = z.object({
  phoneNumber: phoneInputSchema,
  code: z.string().regex(/^\d{6}$/, "Kod 6 haneli olmalıdır"),
  newPassword: passwordSchema,
});

// POST /api/auth/password/reset — yönetimden alınan tek kullanımlık kodla şifre belirleme
authRoutes.post("/password/reset", async (c) => {
  const body = resetSchema.parse(await c.req.json());
  return c.json(successResponse(await authService.resetPasswordWithCode(body)));
});

// GET /api/auth/me
authRoutes.get("/me", authMiddleware, async (c) => {
  const user = c.get("user");
  return c.json(successResponse(await authService.getMe(user._id)));
});

const changePasswordSchema = z.object({
  currentPassword: z.string().max(PASSWORD_MAX_LENGTH).optional(),
  newPassword: passwordSchema,
});

// PUT /api/auth/me/password → { token, user } (yeni token; diğer cihazlardaki oturumlar düşer)
authRoutes.put("/me/password", authMiddleware, async (c) => {
  const user = c.get("user");
  const body = changePasswordSchema.parse(await c.req.json());
  return c.json(successResponse(await authService.changePassword(user._id, body)));
});

const updateProfileSchema = z.object({
  name: nameSchema,
  surname: nameSchema,
});

authRoutes.put("/me", authMiddleware, async (c) => {
  const user = c.get("user");
  const {name, surname} = updateProfileSchema.parse(await c.req.json());
  return c.json(successResponse(await authService.updateProfile(user._id!, {name, surname})));
});

// DELETE /api/auth/me - Delete account
authRoutes.delete("/me", authMiddleware, async (c) => {
  const user = c.get("user");
  await authService.deleteAccount(user._id!);
  return c.json(successResponse({success: true, message: "Account deleted successfully"}));
});

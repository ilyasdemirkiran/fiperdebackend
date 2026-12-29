import {ObjectId} from "mongodb";
import {Timestamp} from "firebase-admin/firestore";
import {UserRepository} from "@/repositories/user.repository";
import {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import {CompanyInviteRepository} from "@/repositories/company-invite.repository";
import {verifyFirebaseToken} from "@/config/firebase";
import {AppError} from "@/middleware/error-handler";
import type {FIUser} from "@/types/user/fi_user";
import type {UserCredentials} from "@/types/user/user_credentials";
import {normalizePhoneNumber} from "@/types/phone_number";
import {signAuthToken} from "@/utils/jwt";
import {generateNumericCode, hashSecret, verifySecret} from "@/utils/password";
import {logger} from "@/utils/logger";

export type MeUser = FIUser & { hasPassword: boolean };
export type AuthResult = { token: string; user: MeUser };

export const RESET_CODE_TTL_MS = 72 * 60 * 60 * 1000;
export const RESET_CODE_MAX_ATTEMPTS = 5;

const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/** Telefon numarası başına başarısız giriş sayacı (tek süreç; kaba kuvvete karşı). */
const loginFailures = new Map<string, { count: number; firstAt: number }>();

function assertNotThrottled(phone: string) {
  const entry = loginFailures.get(phone);
  if (!entry) {
    return;
  }
  if (Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.delete(phone);
    return;
  }
  if (entry.count >= LOGIN_MAX_FAILS) {
    throw new AppError(429, "Çok fazla hatalı deneme, lütfen daha sonra tekrar deneyin", "TOO_MANY_ATTEMPTS");
  }
}

function recordLoginFailure(phone: string) {
  const entry = loginFailures.get(phone);
  if (!entry || Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.set(phone, {count: 1, firstAt: Date.now()});
  } else {
    entry.count++;
  }
}

export function resetLoginThrottle() {
  loginFailures.clear();
}

function requirePhone(phone: string): string {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) {
    throw new AppError(400, "Geçersiz telefon numarası", "INVALID_PHONE_NUMBER");
  }
  return normalized;
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;
}

export class AuthService {
  private userRepo: UserRepository;
  private credentialsRepo: UserCredentialsRepository;
  private inviteRepo: CompanyInviteRepository;

  constructor(
    userRepo?: UserRepository,
    credentialsRepo?: UserCredentialsRepository,
    inviteRepo?: CompanyInviteRepository,
  ) {
    this.userRepo = userRepo ?? new UserRepository();
    this.credentialsRepo = credentialsRepo ?? new UserCredentialsRepository();
    this.inviteRepo = inviteRepo ?? new CompanyInviteRepository();
  }

  private toMe(user: FIUser, credentials: UserCredentials | null): MeUser {
    return {...user, hasPassword: !!credentials?.passwordHash};
  }

  private async issue(user: FIUser, credentials: UserCredentials): Promise<AuthResult> {
    const token = await signAuthToken(user._id, credentials.tokenVersion);
    return {token, user: this.toMe(user, credentials)};
  }

  /** Kayıt ekranı için: numara kayıtlı mı, bekleyen davet var mı (firma adı o zaman opsiyonel). */
  async registerCheck(phone: string): Promise<{ registered: boolean; hasPendingInvite: boolean }> {
    const phoneNumber = requirePhone(phone);
    const [user, invites] = await Promise.all([
      this.userRepo.findByPhoneNumber(phoneNumber),
      this.inviteRepo.findPendingByPhone(phoneNumber),
    ]);
    return {registered: !!user, hasPendingInvite: invites.length > 0};
  }

  async register(data: {
    phoneNumber: string;
    name: string;
    surname: string;
    password: string;
    companyName?: string;
    isSupplier?: boolean;
  }): Promise<AuthResult> {
    const phoneNumber = requirePhone(data.phoneNumber);
    const companyName = data.companyName?.trim();

    if (await this.userRepo.findByPhoneNumber(phoneNumber)) {
      throw new AppError(409, "Bu telefon numarası zaten kayıtlı", "PHONE_NUMBER_ALREADY_EXISTS");
    }

    if (!companyName) {
      const invites = await this.inviteRepo.findPendingByPhone(phoneNumber);
      if (invites.length === 0) {
        throw new AppError(400, "Firma adı zorunludur", "COMPANY_NAME_REQUIRED");
      }
    }

    const newUser: FIUser = {
      _id: new ObjectId().toHexString(),
      phoneNumber,
      name: data.name.trim(),
      surname: data.surname.trim(),
      role: "user",
      createdAt: Timestamp.now(),
    };

    // Şifre kullanıcıdan önce yazılır: kayıt arada kesilirse numara alınmış olmaz, yeniden kaydolunabilir.
    // Kullanıcı yazıldıktan sonra kesilirse (firma kurulurken) kişi yazdığı şifreyle girip devam eder.
    const credentials = await this.credentialsRepo.setPassword(newUser._id, await hashSecret(data.password));

    try {
      await this.userRepo.create(newUser);
    } catch (error) {
      await this.credentialsRepo
        .delete(newUser._id)
        .catch((e) => logger.error("Failed to remove credentials of an unfinished registration", e));
      if (isDuplicateKeyError(error)) {
        throw new AppError(409, "Bu telefon numarası zaten kayıtlı", "PHONE_NUMBER_ALREADY_EXISTS");
      }
      throw error;
    }

    if (companyName) {
      const {CompanyService} = await import("./company.service");
      await new CompanyService().createCompany(newUser._id, companyName, data.isSupplier);
    }

    const user = (await this.userRepo.findById(newUser._id)) ?? newUser;
    logger.info("Registered new user", {userId: user._id, withCompany: !!companyName});
    return this.issue(user, credentials);
  }

  async login(phone: string, password: string): Promise<AuthResult> {
    const phoneNumber = requirePhone(phone);
    assertNotThrottled(phoneNumber);

    // Eski veride aynı numarayla birden fazla kullanıcı olabilir: şifresi tutanı al.
    const users = await this.userRepo.findAllByPhoneNumber(phoneNumber);
    const credentials = await this.credentialsRepo.findByIds(users.map((u) => u._id));

    for (const cred of credentials) {
      if (cred.passwordHash && (await verifySecret(password, cred.passwordHash))) {
        const user = users.find((u) => u._id === cred._id)!;
        loginFailures.delete(phoneNumber);
        return this.issue(user, cred);
      }
    }

    recordLoginFailure(phoneNumber);

    const anyPassword = credentials.some((c) => !!c.passwordHash);
    if (users.length > 0 && !anyPassword) {
      // Firebase döneminden kalan, henüz şifre belirlememiş hesap
      throw new AppError(403, "Bu hesap için henüz şifre belirlenmemiş", "PASSWORD_NOT_SET");
    }

    throw new AppError(401, "Telefon numarası veya şifre hatalı", "INVALID_CREDENTIALS");
  }

  /**
   * Eski Firebase oturumu → JWT. Cihazda kalan Firebase oturumu telefon sahipliğinin
   * (geçmişte SMS ile doğrulanmış) kanıtıdır; SMS gönderilmez.
   */
  async exchangeLegacyFirebaseToken(firebaseToken: string): Promise<AuthResult> {
    let uid: string;
    try {
      ({uid} = await verifyFirebaseToken(firebaseToken));
    } catch {
      throw new AppError(401, "Eski oturum doğrulanamadı", "LEGACY_TOKEN_INVALID");
    }

    const user = await this.userRepo.findById(uid);
    if (!user) {
      throw new AppError(404, "Kullanıcı bulunamadı", "LEGACY_USER_NOT_FOUND");
    }

    const credentials = await this.credentialsRepo.getOrCreate(uid, {migratedFromFirebaseAt: new Date()});
    logger.info("Legacy Firebase session exchanged for JWT", {userId: uid, hasPassword: !!credentials.passwordHash});
    return this.issue(user, credentials);
  }

  async getMe(userId: string): Promise<MeUser> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    return this.toMe(user, await this.credentialsRepo.findById(userId));
  }

  /** Şifresi olmayan (taşınmış) hesapta currentPassword gerekmez. Yeni token döner, diğer oturumlar düşer. */
  async changePassword(userId: string, data: { currentPassword?: string; newPassword: string }): Promise<AuthResult> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }

    const existing = await this.credentialsRepo.findById(userId);
    if (existing?.passwordHash) {
      const ok = !!data.currentPassword && (await verifySecret(data.currentPassword, existing.passwordHash));
      if (!ok) {
        throw new AppError(400, "Mevcut şifre hatalı", "INVALID_CURRENT_PASSWORD");
      }
    }

    const credentials = await this.credentialsRepo.setPassword(userId, await hashSecret(data.newPassword));
    logger.info("Password changed", {userId});
    return this.issue(user, credentials);
  }

  /** Sudo, şifresi olmayan / unutan kullanıcı için tek kullanımlık kod üretir; kod kullanıcıya elle iletilir. */
  async createPasswordResetCode(sudoUserId: string, targetUserId: string): Promise<{ code: string; expiresAt: Date }> {
    const user = await this.userRepo.findById(targetUserId);
    if (!user) {
      throw new AppError(404, "User not found");
    }

    const code = generateNumericCode(6);
    const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MS);
    await this.credentialsRepo.setResetCode(targetUserId, {
      codeHash: await hashSecret(code),
      expiresAt,
      attempts: 0,
      createdBy: sudoUserId,
      createdAt: new Date(),
    });

    logger.info("Password reset code created", {targetUserId, by: sudoUserId});
    return {code, expiresAt};
  }

  async resetPasswordWithCode(data: { phoneNumber: string; code: string; newPassword: string }): Promise<AuthResult> {
    const phoneNumber = requirePhone(data.phoneNumber);
    const invalid = () => new AppError(400, "Kod geçersiz veya süresi dolmuş", "INVALID_RESET_CODE");

    const users = await this.userRepo.findAllByPhoneNumber(phoneNumber);
    const credentials = await this.credentialsRepo.findByIds(users.map((u) => u._id));

    for (const cred of credentials) {
      const reset = cred.resetCode;
      if (!reset) {
        continue;
      }
      if (reset.expiresAt.getTime() < Date.now() || reset.attempts >= RESET_CODE_MAX_ATTEMPTS) {
        await this.credentialsRepo.clearResetCode(cred._id);
        continue;
      }
      if (!(await verifySecret(data.code, reset.codeHash))) {
        await this.credentialsRepo.incrementResetAttempts(cred._id);
        continue;
      }

      const user = users.find((u) => u._id === cred._id)!;
      const updated = await this.credentialsRepo.setPassword(user._id, await hashSecret(data.newPassword));
      loginFailures.delete(phoneNumber);
      logger.info("Password set with reset code", {userId: user._id});
      return this.issue(user, updated);
    }

    throw invalid();
  }

  async updateProfile(userId: string, data: { name: string; surname: string }): Promise<FIUser> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }

    const updated = await this.userRepo.update(userId, {
      name: data.name,
      surname: data.surname,
    });

    if (!updated) {
      throw new AppError(500, "Failed to update profile");
    }

    return updated;
  }

  async deleteAccount(userId: string): Promise<void> {
    const user = await this.userRepo.findById(userId);

    if (!user) {
      throw new AppError(404, "User not found");
    }

    if (user.companyId) {
      const {CompanyRepository} = await import("@/repositories/company.repository");
      const companyRepo = new CompanyRepository();
      const company = await companyRepo.findById(user.companyId);

      if (company && company.creatorUserId === userId) {
        // Owner deleting account -> Delete entire company first
        const {CompanyService} = await import("./company.service");
        await new CompanyService().deleteCompany(userId);
      } else {
        // Regular member -> Remove from company
        await companyRepo.removeUser(user.companyId, userId);
      }
    }

    // Onay bekleyen katılma isteği yöneticide kalmasın
    await this.inviteRepo.releaseJoinRequests(userId);
    await this.userRepo.delete(userId);
    await this.credentialsRepo.delete(userId);

    logger.info("Account deleted", {userId});
  }
}

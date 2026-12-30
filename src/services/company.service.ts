import { CompanyRepository } from "@/repositories/company.repository";
import { CompanyInviteRepository } from "@/repositories/company-invite.repository";
import { UserRepository } from "@/repositories/user.repository";
import { SupplierService } from "@/services/supplier.service";
import { VendorRepository } from "@/repositories/vendor.repository";
import { AppError } from "@/middleware/error-handler";
import { Timestamp } from "firebase-admin/firestore";
import type { Company } from "@/types/company/company";
import type { CompanyInvite, JoinRequest, MyJoinRequest } from "@/types/company/company_invite";
import type { FIUser } from "@/types/user/fi_user";
import { isAdmin } from "@/types/user/fi_user";
import { logger } from "@/utils/logger";
import { normalizePhoneNumber } from "@/types/phone_number";
import { ObjectId } from "mongodb";

/** Firma üyeliği değişince rol sıfırlanır; sudo yetkisi firmadan bağımsızdır, korunur */
function keepSudo(user: Pick<FIUser, "role">, role: "admin" | "user"): FIUser["role"] {
  return user.role === "sudo" ? "sudo" : role;
}

export class CompanyService {
  private companyRepo: CompanyRepository;
  private inviteRepo: CompanyInviteRepository;
  private userRepo: UserRepository;
  private supplierService: Pick<SupplierService, "handleCompanyDeletion" | "setSupplier">;

  constructor(
    companyRepo?: CompanyRepository,
    inviteRepo?: CompanyInviteRepository,
    userRepo?: UserRepository,
    supplierService?: Pick<SupplierService, "handleCompanyDeletion" | "setSupplier">
  ) {
    this.companyRepo = companyRepo ?? new CompanyRepository();
    this.inviteRepo = inviteRepo ?? new CompanyInviteRepository();
    this.userRepo = userRepo ?? new UserRepository();
    this.supplierService = supplierService ?? new SupplierService();
  }

  /** `isSupplier`: kurarken "Tedarikçiyim" seçildi; firma "Sadece katalog" görünümünde tedarikçi olur; perdeciler `catalogName`'i görür */
  async createCompany(userId: string, name: string, isSupplier = false, catalogName?: string): Promise<Company> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (user.companyId) {
      throw new AppError(400, "User already has a company", "ALREADY_IN_COMPANY");
    }

    // Creator becomes admin
    const company: Omit<Company, "_id"> = {
      name,
      creatorUserId: userId,
      userIds: [userId],
      registrationAgreement: true,
      createdAt: Timestamp.now(),
      isDemo: false,
    };

    const insertedCompany = await this.companyRepo.create(company);
    const companyIdStr = insertedCompany._id.toHexString();
    // Aynı anda gelen ikinci istek de yukarıdaki kontrolü geçmiş olabilir: kullanıcı bağlanamazsa bu firma sahipsiz kalmasın
    if (!(await this.userRepo.joinCompany(userId, companyIdStr, keepSudo(user, "admin")))) {
      await this.companyRepo.delete(companyIdStr);
      throw new AppError(400, "User already has a company", "ALREADY_IN_COMPANY");
    }

    // Başka bir firmada onay bekliyorduysa o istek düşer
    await this.inviteRepo.releaseJoinRequests(userId);

    // If a demo company exists, copy its entire tenant database into the new company's database
    try {
      const demoCompany = await this.companyRepo.findDemoCompany();
      if (demoCompany && demoCompany._id) {
        const demoCompanyIdStr = demoCompany._id.toHexString();
        const { copyTenantDatabase } = await import("@/config/database");
        await copyTenantDatabase(demoCompanyIdStr, companyIdStr);
        logger.info("Demo company database copied to new company", {
          demoCompanyId: demoCompanyIdStr,
          targetCompanyId: companyIdStr,
        });
      }
    } catch (err) {
      logger.error("Failed to copy demo company database during company creation", err, { companyId: companyIdStr });
    }

    logger.info("Company created", { companyId: companyIdStr, userId, isSupplier });
    if (!isSupplier) return insertedCompany;

    // Örnek kayıtlar kopyalandıktan sonra: katalog firmanın veritabanına da yazılır
    try {
      return await this.supplierService.setSupplier(companyIdStr, true, true, catalogName);
    } catch (err) {
      // Firma kuruldu, kayıt yarıda kalmasın; tedarikçilik panelden açılabilir
      logger.error("Failed to open the catalog of a new supplier company", err, { companyId: companyIdStr });
      return insertedCompany;
    }
  }

  async inviteUser(
    inviterId: string,
    companyId: string,
    rawPhone: string
  ): Promise<CompanyInvite> {
    // Kayıt ve davet eşleşmesi E.164 ile yapılır ("+905321234567"); "+90532 123 45 67" gibi
    // biçimli girdi saklanırsa üyelik kontrolü atlanır ve davet kayıtta hiç bulunmaz.
    const phone = normalizePhoneNumber(rawPhone);
    if (!phone) {
      throw new AppError(400, "Invalid phone number", "INVALID_PHONE_NUMBER");
    }

    const inviter = await this.userRepo.findById(inviterId);
    if (!inviter) {
      throw new AppError(404, "Inviter not found");
    }
    if (inviter.companyId !== companyId) {
      throw new AppError(403, "Not authorized to invite for this company");
    }
    if (inviter.role === "user") {
      throw new AppError(403, "User role cannot invite");
    }

    // Check if already invited (pending or waiting for approval)
    const existingInvite = await this.inviteRepo.findOpenByPhoneAndCompany(phone, companyId);
    if (existingInvite) {
      throw new AppError(400, "User already invited", "ALREADY_INVITED");
    }

    // Check if user exists to fill invitedUserId
    const invitedUser = await this.userRepo.findByPhoneNumber(phone);
    if (invitedUser && invitedUser.companyId) {
      throw new AppError(400, "User is already in a company", "ALREADY_IN_COMPANY");
    }

    const inviteData: Omit<CompanyInvite, "_id"> = {
      companyId,
      inviterUserId: inviterId,
      invitedUserId: invitedUser?._id || "",
      invitedPhoneNumber: phone,
      status: "pending",
      createdAt: Timestamp.now(),
    };

    const invite = await this.inviteRepo.create(inviteData);
    logger.info("User invited", { companyId, phone });
    return invite;
  }

  /**
   * Davetlinin yanıtı. Kabul firmaya bağlamaz: numaranın sahibi doğrulanmadığı için katılmayı
   * firma yöneticisi onaylar (`respondToJoinRequest`).
   */
  async respondToInvite(userId: string, inviteId: string, accept: boolean): Promise<void> {
    const invite = await this.inviteRepo.findById(inviteId);
    if (!invite) {
      throw new AppError(404, "Invite not found", "INVITE_NOT_FOUND");
    }
    if (invite.status !== "pending") {
      throw new AppError(400, "Invite no longer pending", "INVITE_NOT_PENDING");
    }

    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }

    // Davet bir telefon numarasına gönderilir; sahibi o numarayla giren kişidir. `invitedUserId` davet
    // anındaki hesaptır: hesap silinip aynı numarayla yeniden kayıt olunduysa eski id'de kalır, bu yüzden
    // tek başına reddetme sebebi değildir (kişi daveti görüyor ama kabul edemiyordu).
    const phoneMatches = user.phoneNumber === invite.invitedPhoneNumber;
    if (!phoneMatches && invite.invitedUserId !== userId) {
      throw new AppError(403, "Invite does not belong to you", "INVITE_NOT_FOR_YOU");
    }

    if (!accept) {
      await this.changeInviteStatus(inviteId, "rejected");
      logger.info("Invite rejected", { inviteId, userId });
      return;
    }

    if (user.companyId) {
      throw new AppError(400, "You are already in a company", "ALREADY_IN_COMPANY");
    }

    // Firma silinmişse davet geçersiz: kabul edilirse kullanıcı olmayan bir firmaya bağlanırdı
    const company = await this.companyRepo.findById(invite.companyId);
    if (!company) {
      await this.inviteRepo.changeStatus(inviteId, "pending", "cancelled");
      throw new AppError(404, "Company no longer exists", "COMPANY_NOT_FOUND");
    }

    await this.changeInviteStatus(inviteId, "awaiting_approval", { joinUserId: userId, joinRequestedAt: Timestamp.now() });
    // Aynı anda tek istek: başka firmada onay bekleniyorsa o düşer
    await this.inviteRepo.releaseJoinRequests(userId, inviteId);

    logger.info("Invite accepted, waiting for approval", { inviteId, userId, companyId: invite.companyId });
  }

  private async changeInviteStatus(
    inviteId: string,
    to: "rejected" | "awaiting_approval",
    set?: Pick<CompanyInvite, "joinUserId" | "joinRequestedAt">
  ): Promise<void> {
    if (!(await this.inviteRepo.changeStatus(inviteId, "pending", to, set))) {
      throw new AppError(400, "Invite no longer pending", "INVITE_NOT_PENDING");
    }
  }

  /** Kullanıcının onay bekleyen isteği; yoksa ya da firma silindiyse null */
  async getMyJoinRequest(userId: string): Promise<MyJoinRequest | null> {
    const invite = await this.inviteRepo.findJoinRequestByUserId(userId);
    const company = invite && (await this.companyRepo.findById(invite.companyId));
    if (!invite || !company) {
      return null;
    }
    return {
      _id: invite._id!.toHexString(),
      companyName: company.name,
      requestedAt: invite.joinRequestedAt ?? invite.createdAt,
    };
  }

  /** Onay beklerken vazgeçme; davet durur, kullanıcı isterse yeniden kabul eder */
  async withdrawJoinRequest(userId: string): Promise<void> {
    const count = await this.inviteRepo.releaseJoinRequests(userId);
    logger.info("Join request withdrawn", { userId, count });
  }

  /** Firmanın onay bekleyen istekleri (yalnızca yönetici) */
  async getJoinRequests(requesterId: string): Promise<JoinRequest[]> {
    const { companyId } = await this.requireCompanyAdmin(requesterId);
    const invites = await this.inviteRepo.findJoinRequestsByCompanyId(companyId);
    const requests = await Promise.all(
      invites.map(async (invite): Promise<JoinRequest | null> => {
        const user = invite.joinUserId ? await this.userRepo.findById(invite.joinUserId) : null;
        // Hesabı silinmiş ya da bu arada başka firmaya girmiş kişi onaylanamaz
        if (!user || user.companyId) {
          return null;
        }
        return {
          _id: invite._id!.toHexString(),
          name: user.name,
          surname: user.surname,
          phoneNumber: user.phoneNumber,
        };
      })
    );
    return requests.filter((request) => request !== null);
  }

  /** Yönetici katılma isteğini onaylar ya da reddeder; kullanıcı ancak onayla firmaya bağlanır */
  async respondToJoinRequest(requesterId: string, inviteId: string, approve: boolean): Promise<void> {
    const { companyId } = await this.requireCompanyAdmin(requesterId);

    const invite = await this.inviteRepo.findById(inviteId);
    if (!invite) {
      throw new AppError(404, "Join request not found", "JOIN_REQUEST_NOT_FOUND");
    }
    if (invite.companyId !== companyId) {
      throw new AppError(403, "Join request belongs to another company");
    }

    // Kullanıcı bu arada vazgeçmiş ya da başka yönetici yanıtlamış olabilir: yalnızca hâlâ bekleyen istek değişir
    if (!(await this.inviteRepo.changeStatus(inviteId, "awaiting_approval", approve ? "accepted" : "rejected"))) {
      throw new AppError(400, "Join request no longer pending", "JOIN_REQUEST_NOT_PENDING");
    }
    if (!approve) {
      logger.info("Join request rejected", { inviteId, requesterId, companyId });
      return;
    }

    const userId = invite.joinUserId!;
    const user = await this.userRepo.findById(userId);
    if (!user || !(await this.userRepo.joinCompany(userId, companyId, keepSudo(user, "user")))) {
      await this.inviteRepo.changeStatus(inviteId, "accepted", "cancelled");
      throw user
        ? new AppError(400, "User is already in a company", "ALREADY_IN_COMPANY")
        : new AppError(404, "User not found", "JOIN_REQUEST_NOT_FOUND");
    }
    await this.companyRepo.addUser(companyId, userId);

    logger.info("Join request approved", { inviteId, userId, requesterId, companyId });
  }

  private async requireCompanyAdmin(userId: string): Promise<{ companyId: string }> {
    const user = await this.userRepo.findById(userId);
    if (!user?.companyId || !isAdmin(user.role)) {
      throw new AppError(403, "Only company admins can manage join requests");
    }
    return { companyId: user.companyId };
  }

  async getCompanyInvites(userId: string, companyId: string): Promise<CompanyInvite[]> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (user.companyId !== companyId) {
      throw new AppError(403, "Not authorized");
    }

    return await this.inviteRepo.findByCompanyId(companyId);
  }

  async getMyInvites(userId: string): Promise<CompanyInvite[]> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }

    const invites = await this.inviteRepo.findPendingByPhone(user.phoneNumber);
    if (invites.length === 0) {
      return [];
    }

    const companyIds = [...new Set(invites.map((i) => i.companyId))];
    const companies = await this.companyRepo.findByIds(companyIds);
    // Map by hex string for lookup
    const companyMap = new Map(companies.map((c) => [c._id.toHexString(), c.name]));

    // Silinmiş firmaların davetleri gösterilmez (kabul edilemezler)
    return invites
      .filter((invite) => companyMap.has(invite.companyId))
      .map((invite) => ({
        ...invite,
        companyName: companyMap.get(invite.companyId),
      }));
  }

  async getMyCompany(userId: string): Promise<Company | null> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }

    // Firmasız kullanıcı (ekipten çıkarılmış, kayıt sonrası) için null; boş id 400 INVALID_ID dönüyordu
    if (!user.companyId) {
      return null;
    }
    return await this.companyRepo.findById(user.companyId);
  }

  async getCompanyUsers(userId: string, companyId: string): Promise<FIUser[]> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (user.companyId !== companyId) {
      throw new AppError(403, "Not authorized");
    }

    return await this.userRepo.findByCompanyId(companyId);
  }

  async promoteUser(requesterId: string, companyId: string, targetUserId: string): Promise<void> {
    const requester = await this.userRepo.findById(requesterId);
    if (!requester || requester.companyId !== companyId || !isAdmin(requester.role)) {
      throw new AppError(403, "Not authorized to promote users");
    }

    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    if (company.creatorUserId === targetUserId) {
      throw new AppError(400, "Cannot change role of company owner");
    }

    const targetUser = await this.userRepo.findById(targetUserId);
    // Sudo bir firmaya "geçiş" yapınca companyId'si o firma olur ama ekip üyesi değildir (ekip listesinde
    // görünmez): firma yöneticisi sudo'nun rolünü değiştiremez, onu çıkaramaz.
    if (!targetUser || targetUser.companyId !== companyId || targetUser.role === "sudo") {
      throw new AppError(404, "Target user not found in company");
    }

    await this.userRepo.update(targetUserId, { role: "admin" });
    logger.info("User promoted", { companyId, targetUserId, requesterId });
  }

  async demoteUser(requesterId: string, companyId: string, targetUserId: string): Promise<void> {
    const requester = await this.userRepo.findById(requesterId);
    if (!requester || requester.companyId !== companyId || !isAdmin(requester.role)) {
      throw new AppError(403, "Not authorized to demote users");
    }

    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    if (company.creatorUserId === targetUserId) {
      throw new AppError(400, "Cannot change role of company owner");
    }

    const targetUser = await this.userRepo.findById(targetUserId);
    // Sudo bir firmaya "geçiş" yapınca companyId'si o firma olur ama ekip üyesi değildir (ekip listesinde
    // görünmez): firma yöneticisi sudo'nun rolünü değiştiremez, onu çıkaramaz.
    if (!targetUser || targetUser.companyId !== companyId || targetUser.role === "sudo") {
      throw new AppError(404, "Target user not found in company");
    }

    await this.userRepo.update(targetUserId, { role: "user" });
    logger.info("User demoted", { companyId, targetUserId, requesterId });
  }

  async removeUserFromCompany(requesterId: string, companyId: string, targetUserId: string): Promise<void> {
    const requester = await this.userRepo.findById(requesterId);
    if (!requester || requester.companyId !== companyId || !isAdmin(requester.role)) {
      throw new AppError(403, "Not authorized to remove users");
    }

    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    if (company.creatorUserId === targetUserId) {
      throw new AppError(400, "Cannot remove company owner");
    }

    const targetUser = await this.userRepo.findById(targetUserId);
    // Sudo bir firmaya "geçiş" yapınca companyId'si o firma olur ama ekip üyesi değildir (ekip listesinde
    // görünmez): firma yöneticisi sudo'nun rolünü değiştiremez, onu çıkaramaz.
    if (!targetUser || targetUser.companyId !== companyId || targetUser.role === "sudo") {
      throw new AppError(404, "Target user not found in company");
    }

    await this.companyRepo.removeUser(companyId, targetUserId);
    await this.userRepo.update(targetUserId, { companyId: undefined, role: "user" });

    logger.info("User removed from company", { companyId, targetUserId, requesterId });
  }

  async leaveCompany(userId: string): Promise<void> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (!user.companyId) {
      throw new AppError(400, "User is not in a company");
    }

    const companyId = user.companyId;
    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    if (company.creatorUserId === userId) {
      throw new AppError(400, "Company owner cannot leave the company");
    }

    await this.companyRepo.removeUser(companyId, userId);
    await this.userRepo.update(userId, { companyId: undefined, role: keepSudo(user, "user") });

    logger.info("User left company", { companyId, userId });
  }

  async deleteInvite(requesterId: string, inviteId: string): Promise<void> {
    const requester = await this.userRepo.findById(requesterId);
    if (!requester || !requester.companyId || !isAdmin(requester.role)) {
      throw new AppError(403, "Not authorized to delete invites");
    }

    const invite = await this.inviteRepo.findById(inviteId);
    if (!invite) {
      throw new AppError(404, "Invite not found");
    }

    if (invite.companyId !== requester.companyId) {
      throw new AppError(403, "Invite belongs to another company");
    }

    await this.inviteRepo.delete(inviteId);
    logger.info("Invite deleted", { inviteId, requesterId });
  }

  /** Tedarikçinin görünümü: `true` satış ekranlarını gizler. Tedarikçi firmanın yöneticisi değiştirir, veri silinmez */
  async updateCatalogOnly(userId: string, catalogOnly: boolean): Promise<Company> {
    const user = await this.userRepo.findById(userId);
    const company = user?.companyId && isAdmin(user.role) ? await this.companyRepo.findById(user.companyId) : null;
    if (!company?.isSupplier) {
      throw new AppError(403, "Only supplier admins can do this", "SUPPLIER_ONLY");
    }

    const companyId = user!.companyId!;
    const updated = await this.companyRepo.update(companyId, { catalogOnly });
    if (!updated) {
      throw new AppError(404, "Company not found");
    }
    // Ekibin açık ekranları bir sonraki heartbeat'te güncellensin
    await this.companyRepo.bumpCatalogVersion(companyId);

    logger.info("Supplier view updated", { companyId, catalogOnly, userId });
    return updated;
  }

  /** Firmanın varsayılan KDV'si (yalnızca yönetici); null kaldırır */
  async updateDefaultVatRate(userId: string, vatRate: number | null): Promise<Company> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (!user.companyId) {
      throw new AppError(400, "User is not in a company");
    }
    if (!isAdmin(user.role)) {
      throw new AppError(403, "Only admins can update the default VAT rate");
    }

    const updated = await this.companyRepo.update(
      user.companyId,
      vatRate === null ? {} : { defaultVatRate: vatRate },
      vatRate === null ? ["defaultVatRate"] : []
    );
    if (!updated) {
      throw new AppError(404, "Company not found");
    }

    logger.info("Company default VAT updated", { companyId: user.companyId, vatRate, userId });
    return updated;
  }

  async updateCompanyName(userId: string, name: string): Promise<Company> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (!user.companyId) {
      throw new AppError(400, "User is not in a company");
    }
    if (!isAdmin(user.role)) {
      throw new AppError(403, "Only admins can update company name");
    }

    const company = await this.companyRepo.findById(user.companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    const updated = await this.companyRepo.update(user.companyId, { name });
    if (!updated) {
      throw new AppError(500, "Failed to update company");
    }

    logger.info("Company name updated", { companyId: user.companyId, name, userId });
    return updated;
  }

  async deleteCompany(userId: string): Promise<void> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (!user.companyId) {
      throw new AppError(400, "User is not in a company");
    }

    const companyId = user.companyId;
    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    if (company.creatorUserId !== userId) {
      throw new AppError(403, "Only the company owner can delete the company");
    }

    // 0. Tedarikçi bağlantıları biter: sonraki aktarım silinen veritabanını yeniden oluşturmasın
    await this.supplierService.handleCompanyDeletion(companyId);

    // 1. Reset all users in the company
    const users = await this.userRepo.findByCompanyId(companyId);
    for (const u of users) {
      await this.userRepo.update(u._id, { companyId: undefined, role: "user" });
    }
    // Üye listesi sudo'yu içermez: firmayı silen sudo ise kendisi de firmadan çıkar, yetkisi kalır
    if (user.role === "sudo") {
      await this.userRepo.update(userId, { companyId: undefined });
    }

    // 2. Drop the company database
    const { dropCompanyDatabase } = await import("@/config/database");
    await dropCompanyDatabase(companyId);

    // 3. Delete the company document
    await this.companyRepo.delete(companyId);

    // 4. Bekleyen davetler kabul edilirse kullanıcı silinmiş firmaya bağlanırdı
    await this.inviteRepo.cancelOpenByCompanyId(companyId);

    logger.info("Company deleted", { companyId, deletedBy: userId });
  }

  async uploadCompanyLogo(
    userId: string,
    companyId: string,
    files: {
      original?: { filename: string; mimeType: string; data: Buffer };
      mini?: { filename: string; mimeType: string; data: Buffer };
    }
  ): Promise<Company> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (user.companyId !== companyId) {
      throw new AppError(403, "Not authorized for this company");
    }

    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    const isOwner = company.creatorUserId === userId;
    const isUserAdmin = user.role === "admin" || user.role === "sudo";
    if (!isOwner && !isUserAdmin) {
      throw new AppError(403, "Only admin or company owner can manage logo");
    }

    const updates: Partial<Company> = {};

    if (files.original) {
      if (company.logoOriginalFileId) {
        await this.companyRepo.deleteLogoFromGridFS(companyId, company.logoOriginalFileId);
      }
      const originalFileId = await this.companyRepo.uploadLogoToGridFS(
        companyId,
        files.original.filename,
        files.original.data,
        files.original.mimeType
      );
      updates.logoOriginalFileId = originalFileId;
    }

    if (files.mini) {
      if (company.logoMiniFileId) {
        await this.companyRepo.deleteLogoFromGridFS(companyId, company.logoMiniFileId);
      }
      const miniFileId = await this.companyRepo.uploadLogoToGridFS(
        companyId,
        files.mini.filename,
        files.mini.data,
        files.mini.mimeType
      );
      updates.logoMiniFileId = miniFileId;
    }

    const updatedCompany = await this.companyRepo.update(companyId, updates);
    if (!updatedCompany) {
      throw new AppError(500, "Failed to update company logo references");
    }

    return updatedCompany;
  }

  async deleteCompanyLogo(userId: string, companyId: string): Promise<Company> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppError(404, "User not found");
    }
    if (user.companyId !== companyId) {
      throw new AppError(403, "Not authorized for this company");
    }

    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    const isUserAdmin = user.role === "admin" || user.role === "sudo";
    if (!isUserAdmin) {
      throw new AppError(403, "Only admin can manage the logo");
    }

    if (company.logoOriginalFileId) {
      await this.companyRepo.deleteLogoFromGridFS(companyId, company.logoOriginalFileId);
    }
    if (company.logoMiniFileId) {
      await this.companyRepo.deleteLogoFromGridFS(companyId, company.logoMiniFileId);
    }

    const updatedCompany = await this.companyRepo.update(companyId, {
      logoOriginalFileId: null as any,
      logoMiniFileId: null as any
    });

    if (!updatedCompany) {
      throw new AppError(500, "Failed to delete company logo references");
    }

    return updatedCompany;
  }

  async getCompanyLogo(
    companyId: string,
    type: "mini" | "original"
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const company = await this.companyRepo.findById(companyId);
    if (!company) {
      throw new AppError(404, "Company not found");
    }

    const fileId = type === "mini" ? company.logoMiniFileId : company.logoOriginalFileId;
    if (!fileId) {
      throw new AppError(404, `Company logo (${type}) not found`);
    }

    return await this.companyRepo.downloadLogoFromGridFS(companyId, fileId);
  }
}

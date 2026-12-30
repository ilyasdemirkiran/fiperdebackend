import { describe, expect, it, mock, beforeEach, spyOn } from "bun:test";
import { CompanyService } from "./company.service";
import { AppError } from "@/middleware/error-handler";
import type { CompanyRepository } from "@/repositories/company.repository";
import type { CompanyInviteRepository } from "@/repositories/company-invite.repository";
import type { UserRepository } from "@/repositories/user.repository";
import type { Company } from "@/types/company/company";
import type { CompanyInvite } from "@/types/company/company_invite";
import type { FIUser } from "@/types/user/fi_user";
import { ObjectId } from "mongodb";
import { Timestamp } from "firebase-admin/firestore";
import { logger } from "@/utils/logger";

// Mock database functions used by CompanyService
const mockCopyTenantDatabase = mock();
const mockDropCompanyDatabase = mock();
mock.module("@/config/database", () => ({
  copyTenantDatabase: mockCopyTenantDatabase,
  dropCompanyDatabase: mockDropCompanyDatabase,
}));

const mockHandleCompanyDeletion = mock(async () => {});
const mockSetSupplier = mock();

describe("CompanyService Unit Tests", () => {
  let companyService: CompanyService;
  let mockCompanyRepo: Partial<CompanyRepository>;
  let mockInviteRepo: Partial<CompanyInviteRepository>;
  let mockUserRepo: Partial<UserRepository>;

  beforeEach(() => {
    // Silence console logging during test runs
    mockCopyTenantDatabase.mockReset();
    mockDropCompanyDatabase.mockReset();
    mockSetSupplier.mockReset();
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "error").mockImplementation(() => {});
    spyOn(logger, "warn").mockImplementation(() => {});

    mockCompanyRepo = {
      create: mock(),
      findById: mock(),
      findByIds: mock(),
      findDemoCompany: mock(),
      update: mock(),
      bumpCatalogVersion: mock(),
      delete: mock(),
      addUser: mock(),
      removeUser: mock(),
      uploadLogoToGridFS: mock(),
      deleteLogoFromGridFS: mock(),
      downloadLogoFromGridFS: mock(),
    };

    mockInviteRepo = {
      create: mock(),
      findById: mock(),
      findByCompanyId: mock(),
      findPendingByPhone: mock(),
      findOpenByPhoneAndCompany: mock(),
      changeStatus: mock(async () => true),
      findJoinRequestByUserId: mock(async () => null),
      findJoinRequestsByCompanyId: mock(async () => []),
      releaseJoinRequests: mock(async () => 0),
      delete: mock(),
      cancelOpenByCompanyId: mock(),
    };

    mockUserRepo = {
      findById: mock(),
      findByPhoneNumber: mock(),
      findByCompanyId: mock(),
      update: mock(),
      joinCompany: mock(async () => true),
    };

    companyService = new CompanyService(
      mockCompanyRepo as CompanyRepository,
      mockInviteRepo as CompanyInviteRepository,
      mockUserRepo as UserRepository,
      { handleCompanyDeletion: mockHandleCompanyDeletion, setSupplier: mockSetSupplier }
    );
  });

  describe("createCompany", () => {
    it("should create company, make creator admin, and copy demo database if available", async () => {
      const user: FIUser = {
        _id: "user-1",
        phoneNumber: "+905551112233",
        name: "Ali",
        surname: "Veli",
        role: "user",
        createdAt: Timestamp.now(),
      };
      (mockUserRepo.findById as any).mockResolvedValue(user);

      const generatedId = new ObjectId();
      const createdCompany: Company = {
        _id: generatedId,
        name: "Test Perde",
        creatorUserId: "user-1",
        userIds: ["user-1"],
        registrationAgreement: true,
        createdAt: Timestamp.now(),
        isDemo: false,
      };
      (mockCompanyRepo.create as any).mockResolvedValue(createdCompany);

      const demoCompanyId = new ObjectId();
      (mockCompanyRepo.findDemoCompany as any).mockResolvedValue({
        _id: demoCompanyId,
        name: "Demo Co",
        isDemo: true,
      });
      mockCopyTenantDatabase.mockResolvedValue(undefined);

      const result = await companyService.createCompany("user-1", "Test Perde");

      expect(mockCompanyRepo.create).toHaveBeenCalled();
      expect(mockUserRepo.joinCompany).toHaveBeenCalledWith("user-1", generatedId.toHexString(), "admin");
      expect(mockCopyTenantDatabase).toHaveBeenCalledWith(
        demoCompanyId.toHexString(),
        generatedId.toHexString()
      );
      expect(result).toEqual(createdCompany);
    });

    it("should throw AppError(404) if user does not exist", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(null);

      expect(companyService.createCompany("missing-user", "Co")).rejects.toThrow(
        new AppError(404, "User not found")
      );
      expect(mockCompanyRepo.create).not.toHaveBeenCalled();
    });

    it("should throw AppError(400) if user already belongs to a company", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "user-1",
        companyId: "existing-company-id",
      });

      expect(companyService.createCompany("user-1", "Co")).rejects.toThrow(
        new AppError(400, "User already has a company")
      );
      expect(mockCompanyRepo.create).not.toHaveBeenCalled();
    });

    it("removes the company it inserted when a simultaneous request attached the user first", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-1", role: "user" });
      const generatedId = new ObjectId();
      (mockCompanyRepo.create as any).mockResolvedValue({ _id: generatedId, name: "Second Co" });
      (mockUserRepo.joinCompany as any).mockResolvedValue(false);

      await expect(companyService.createCompany("user-1", "Second Co")).rejects.toMatchObject({
        statusCode: 400,
        code: "ALREADY_IN_COMPANY",
      });
      expect(mockCompanyRepo.delete).toHaveBeenCalledWith(generatedId.toHexString());
      expect(mockCopyTenantDatabase).not.toHaveBeenCalled();
    });

    it("should succeed even if demo database copying fails", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "user-1",
      });
      const generatedId = new ObjectId();
      (mockCompanyRepo.create as any).mockResolvedValue({
        _id: generatedId,
        name: "Test Co",
      });
      (mockCompanyRepo.findDemoCompany as any).mockResolvedValue({
        _id: new ObjectId(),
      });
      mockCopyTenantDatabase.mockRejectedValue(new Error("Mongo connection timeout"));

      const result = await companyService.createCompany("user-1", "Test Co");
      expect(result._id).toEqual(generatedId);
    });
  });

  describe("inviteUser", () => {
    const validInviter: FIUser = {
      _id: "admin-1",
      phoneNumber: "+905551111111",
      name: "Admin",
      surname: "One",
      role: "admin",
      companyId: "comp-1",
      createdAt: Timestamp.now(),
    };

    it("should throw AppError(404) if inviter is not found", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(null);

      expect(companyService.inviteUser("missing", "comp-1", "+905552222222")).rejects.toThrow(
        new AppError(404, "Inviter not found")
      );
    });

    it("should throw AppError(403) if inviter is from a different company", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        ...validInviter,
        companyId: "other-comp",
      });

      expect(companyService.inviteUser("admin-1", "comp-1", "+905552222222")).rejects.toThrow(
        new AppError(403, "Not authorized to invite for this company")
      );
    });

    it("should throw AppError(403) if inviter has regular 'user' role", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        ...validInviter,
        role: "user",
      });

      expect(companyService.inviteUser("admin-1", "comp-1", "+905552222222")).rejects.toThrow(
        new AppError(403, "User role cannot invite")
      );
    });

    it("should throw AppError(400) if phone already has a pending invite for this company", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(validInviter);
      (mockInviteRepo.findOpenByPhoneAndCompany as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
      });

      expect(companyService.inviteUser("admin-1", "comp-1", "+905552222222")).rejects.toThrow(
        new AppError(400, "User already invited")
      );
    });

    it("should throw AppError(400) if invited user already belongs to a company", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(validInviter);
      (mockInviteRepo.findOpenByPhoneAndCompany as any).mockResolvedValue(null);
      (mockUserRepo.findByPhoneNumber as any).mockResolvedValue({
        _id: "target-user",
        companyId: "another-company",
      });

      expect(companyService.inviteUser("admin-1", "comp-1", "+905552222222")).rejects.toThrow(
        new AppError(400, "User is already in a company")
      );
    });

    it("should create pending invite successfully when phone exists in system without company", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(validInviter);
      (mockInviteRepo.findOpenByPhoneAndCompany as any).mockResolvedValue(null);
      (mockUserRepo.findByPhoneNumber as any).mockResolvedValue({
        _id: "target-user-without-comp",
        phoneNumber: "+905552222222",
      });

      const mockInvite: CompanyInvite = {
        _id: new ObjectId(),
        companyId: "comp-1",
        inviterUserId: "admin-1",
        invitedUserId: "target-user-without-comp",
        invitedPhoneNumber: "+905552222222",
        status: "pending",
        createdAt: Timestamp.now(),
      };
      (mockInviteRepo.create as any).mockResolvedValue(mockInvite);

      const result = await companyService.inviteUser("admin-1", "comp-1", "+905552222222");

      expect(mockInviteRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: "comp-1",
          inviterUserId: "admin-1",
          invitedUserId: "target-user-without-comp",
          invitedPhoneNumber: "+905552222222",
          status: "pending",
        })
      );
      expect(result).toEqual(mockInvite);
    });
  });

  describe("inviteUser phone normalization", () => {
    const inviter: FIUser = {
      _id: "admin-1",
      phoneNumber: "+905551111111",
      name: "Admin",
      surname: "One",
      role: "admin",
      companyId: "comp-1",
      createdAt: Timestamp.now(),
    };

    it("stores and looks up the invite by the E.164 number, whatever the input format", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(inviter);
      (mockInviteRepo.findOpenByPhoneAndCompany as any).mockResolvedValue(null);
      (mockUserRepo.findByPhoneNumber as any).mockResolvedValue(null);
      (mockInviteRepo.create as any).mockImplementation(async (data: any) => ({ _id: new ObjectId(), ...data }));

      for (const input of ["0532 123 45 67", "532 123 45 67", "+90 (532) 123-45-67", "+90532 123 45 67"]) {
        const invite = await companyService.inviteUser("admin-1", "comp-1", input);
        expect(invite.invitedPhoneNumber).toBe("+905321234567");
        expect(mockInviteRepo.findOpenByPhoneAndCompany).toHaveBeenLastCalledWith("+905321234567", "comp-1");
        expect(mockUserRepo.findByPhoneNumber).toHaveBeenLastCalledWith("+905321234567");
      }
    });

    it("finds a member typed with spaces and refuses to invite them again", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(inviter);
      (mockInviteRepo.findOpenByPhoneAndCompany as any).mockResolvedValue(null);
      (mockUserRepo.findByPhoneNumber as any).mockImplementation(async (phone: string) =>
        phone === "+905067512584" ? { _id: "member-1", phoneNumber: phone, companyId: "comp-1" } : null,
      );

      await expect(companyService.inviteUser("admin-1", "comp-1", "506 751 25 84")).rejects.toMatchObject({
        statusCode: 400,
        code: "ALREADY_IN_COMPANY",
      });
      expect(mockInviteRepo.create).not.toHaveBeenCalled();
    });

    it("rejects a number that cannot be normalized before touching the database", async () => {
      await expect(companyService.inviteUser("admin-1", "comp-1", "abcdefghijk")).rejects.toMatchObject({
        statusCode: 400,
        code: "INVALID_PHONE_NUMBER",
      });
      expect(mockUserRepo.findById).not.toHaveBeenCalled();
      expect(mockInviteRepo.create).not.toHaveBeenCalled();
    });
  });

  describe("respondToInvite", () => {
    it("should throw AppError(404) if invite is not found", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue(null);

      expect(companyService.respondToInvite("user-1", "invite-1", true)).rejects.toThrow(
        new AppError(404, "Invite not found")
      );
    });

    it("should throw AppError(400) if invite status is not pending", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "accepted",
      });

      expect(companyService.respondToInvite("user-1", "invite-1", true)).rejects.toThrow(
        new AppError(400, "Invite no longer pending")
      );
    });

    it("should throw AppError(403) if invite belongs to a different user and phone", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
        invitedUserId: "different-user",
        invitedPhoneNumber: "+905559999999",
      });
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-1", phoneNumber: "+905551112233" });

      expect(companyService.respondToInvite("user-1", "invite-1", true)).rejects.toThrow(
        new AppError(403, "Invite does not belong to you")
      );
    });

    it("lets a user who re-registered with the invited number accept (stale invitedUserId)", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
        invitedUserId: "deleted-old-account",
        invitedPhoneNumber: "+905551112233",
        companyId: "comp-100",
      });
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-1", phoneNumber: "+905551112233", role: "user" });
      (mockCompanyRepo.findById as any).mockResolvedValue({ _id: new ObjectId() });

      await companyService.respondToInvite("user-1", "invite-1", true);

      expect((mockInviteRepo.changeStatus as any).mock.calls[0].slice(0, 3)).toEqual([
        "invite-1", "pending", "awaiting_approval",
      ]);
    });

    it("cancels an invite of a deleted company instead of attaching the user to it", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
        invitedUserId: "user-1",
        companyId: "deleted-comp",
      });
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-1", role: "user" });
      (mockCompanyRepo.findById as any).mockResolvedValue(null);

      expect(companyService.respondToInvite("user-1", "invite-1", true)).rejects.toThrow(
        new AppError(404, "Company no longer exists")
      );
      await Promise.resolve();
      expect(mockCompanyRepo.addUser).not.toHaveBeenCalled();
      expect(mockUserRepo.joinCompany).not.toHaveBeenCalled();
    });

    it("does not attach the user when the invite was cancelled in the meantime", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
        invitedUserId: "user-1",
        companyId: "comp-100",
      });
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-1", role: "user" });
      (mockCompanyRepo.findById as any).mockResolvedValue({ _id: new ObjectId() });
      (mockInviteRepo.changeStatus as any).mockResolvedValue(false);

      await expect(companyService.respondToInvite("user-1", "invite-1", true)).rejects.toMatchObject({
        code: "INVITE_NOT_PENDING",
      });
      expect(mockInviteRepo.releaseJoinRequests).not.toHaveBeenCalled();
    });

    it("should reject invite properly when accept = false", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
        invitedUserId: "user-1",
      });
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-1", role: "user" });

      await companyService.respondToInvite("user-1", "invite-1", false);

      expect((mockInviteRepo.changeStatus as any).mock.calls[0].slice(0, 3)).toEqual(["invite-1", "pending", "rejected"]);
      expect(mockCompanyRepo.addUser).not.toHaveBeenCalled();
    });

    it("waits for the admin instead of attaching the user when the invite is accepted", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
        invitedUserId: "user-1",
        companyId: "comp-100",
      });
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "user-1",
        companyId: undefined,
      });
      (mockCompanyRepo.findById as any).mockResolvedValue({ _id: new ObjectId() });

      await companyService.respondToInvite("user-1", "invite-1", true);

      expect(mockInviteRepo.changeStatus).toHaveBeenCalledWith(
        "invite-1", "pending", "awaiting_approval", expect.objectContaining({ joinUserId: "user-1" }),
      );
      expect(mockInviteRepo.releaseJoinRequests).toHaveBeenCalledWith("user-1", "invite-1");
      expect(mockCompanyRepo.addUser).not.toHaveBeenCalled();
      expect(mockUserRepo.joinCompany).not.toHaveBeenCalled();
    });

    it("should throw AppError(400) if user trying to accept is already in another company", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        status: "pending",
        invitedUserId: "user-1",
        companyId: "comp-100",
      });
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "user-1",
        companyId: "already-in-a-company",
      });

      expect(companyService.respondToInvite("user-1", "invite-1", true)).rejects.toThrow(
        new AppError(400, "You are already in a company")
      );
    });
  });

  describe("join requests", () => {
    const waiting = { _id: new ObjectId(), companyId: "comp-1", joinUserId: "u1", createdAt: Timestamp.now() };
    const users: Record<string, Partial<FIUser>> = {
      "admin-1": { _id: "admin-1", companyId: "comp-1", role: "admin" },
      "member-1": { _id: "member-1", companyId: "comp-1", role: "user" },
      "sudo-u": { _id: "sudo-u", role: "sudo" },
      u1: { _id: "u1", role: "user", name: "Ayşe", surname: "Kaya", phoneNumber: "+905551112233" },
      busy: { _id: "busy", role: "user", companyId: "comp-2" },
    };

    beforeEach(() => {
      (mockUserRepo.findById as any).mockImplementation(async (id: string) => users[id] ?? null);
      (mockInviteRepo.findById as any).mockResolvedValue({ ...waiting, status: "awaiting_approval" });
    });

    it("attaches the user as a member only when an admin approves", async () => {
      await companyService.respondToJoinRequest("admin-1", "invite-1", true);

      expect(mockInviteRepo.changeStatus).toHaveBeenCalledWith("invite-1", "awaiting_approval", "accepted");
      expect(mockUserRepo.joinCompany).toHaveBeenCalledWith("u1", "comp-1", "user");
      expect(mockCompanyRepo.addUser).toHaveBeenCalledWith("comp-1", "u1");
    });

    it("keeps the sudo role when a sudo is approved", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({ ...waiting, joinUserId: "sudo-u" });
      await companyService.respondToJoinRequest("admin-1", "invite-1", true);
      expect(mockUserRepo.joinCompany).toHaveBeenCalledWith("sudo-u", "comp-1", "sudo");
    });

    it("does not attach the user when the admin rejects", async () => {
      await companyService.respondToJoinRequest("admin-1", "invite-1", false);

      expect(mockInviteRepo.changeStatus).toHaveBeenCalledWith("invite-1", "awaiting_approval", "rejected");
      expect(mockUserRepo.joinCompany).not.toHaveBeenCalled();
    });

    it("refuses members and users without a company with 403", async () => {
      for (const id of ["member-1", "u1", "nobody"]) {
        await expect(companyService.respondToJoinRequest(id, "invite-1", true)).rejects.toMatchObject({ statusCode: 403 });
        await expect(companyService.getJoinRequests(id)).rejects.toMatchObject({ statusCode: 403 });
      }
      expect(mockInviteRepo.changeStatus).not.toHaveBeenCalled();
    });

    it("refuses the request of another company with 403", async () => {
      (mockInviteRepo.findById as any).mockResolvedValue({ ...waiting, companyId: "comp-2" });
      await expect(companyService.respondToJoinRequest("admin-1", "invite-1", true)).rejects.toMatchObject({ statusCode: 403 });
      expect(mockInviteRepo.changeStatus).not.toHaveBeenCalled();
    });

    it("does not attach a user who withdrew in the meantime", async () => {
      (mockInviteRepo.changeStatus as any).mockResolvedValue(false);
      await expect(companyService.respondToJoinRequest("admin-1", "invite-1", true)).rejects.toMatchObject({
        code: "JOIN_REQUEST_NOT_PENDING",
      });
      expect(mockUserRepo.joinCompany).not.toHaveBeenCalled();
    });

    it("cancels the request when the user joined another company in the meantime", async () => {
      (mockUserRepo.joinCompany as any).mockResolvedValue(false);
      await expect(companyService.respondToJoinRequest("admin-1", "invite-1", true)).rejects.toMatchObject({
        code: "ALREADY_IN_COMPANY",
      });
      expect(mockInviteRepo.changeStatus).toHaveBeenLastCalledWith("invite-1", "accepted", "cancelled");
      expect(mockCompanyRepo.addUser).not.toHaveBeenCalled();
    });

    it("lists who is waiting, without deleted accounts and people who joined elsewhere", async () => {
      (mockInviteRepo.findJoinRequestsByCompanyId as any).mockResolvedValue([
        waiting,
        { ...waiting, _id: new ObjectId(), joinUserId: "deleted" },
        { ...waiting, _id: new ObjectId(), joinUserId: "busy" },
      ]);
      const requests = await companyService.getJoinRequests("admin-1");
      expect(requests).toEqual([
        { _id: waiting._id.toHexString(), name: "Ayşe", surname: "Kaya", phoneNumber: "+905551112233" },
      ]);
    });

    it("shows the user the company they are waiting for, and nothing when it was deleted", async () => {
      (mockInviteRepo.findJoinRequestByUserId as any).mockResolvedValue(waiting);
      (mockCompanyRepo.findById as any).mockResolvedValue({ _id: new ObjectId(), name: "Yıldız Perde" });
      expect(await companyService.getMyJoinRequest("u1")).toMatchObject({ companyName: "Yıldız Perde" });

      (mockCompanyRepo.findById as any).mockResolvedValue(null);
      expect(await companyService.getMyJoinRequest("u1")).toBeNull();
    });

    it("drops the waiting request when the user founds a company", async () => {
      (mockCompanyRepo.create as any).mockResolvedValue({ _id: new ObjectId(), name: "Yeni" });
      await companyService.createCompany("u1", "Yeni");
      expect(mockInviteRepo.releaseJoinRequests).toHaveBeenCalledWith("u1");
    });
  });

  describe("promoteUser / demoteUser / removeUserFromCompany", () => {
    const requesterAdmin: FIUser = {
      _id: "admin-1",
      companyId: "comp-1",
      role: "admin",
    } as FIUser;

    const companyDoc: Company = {
      _id: new ObjectId("507f1f77bcf86cd799439011"),
      creatorUserId: "owner-id",
      name: "Comp 1",
    } as any;

    it("should throw AppError(403) when requester is not an admin", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        ...requesterAdmin,
        role: "user",
      });

      expect(companyService.promoteUser("admin-1", "comp-1", "target-id")).rejects.toThrow(
        new AppError(403, "Not authorized to promote users")
      );
    });

    it("should throw AppError(400) when trying to demote or promote company owner", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(requesterAdmin);
      (mockCompanyRepo.findById as any).mockResolvedValue(companyDoc);

      expect(companyService.promoteUser("admin-1", "comp-1", "owner-id")).rejects.toThrow(
        new AppError(400, "Cannot change role of company owner")
      );

      expect(companyService.demoteUser("admin-1", "comp-1", "owner-id")).rejects.toThrow(
        new AppError(400, "Cannot change role of company owner")
      );
    });

    it("should throw AppError(400) when trying to remove company owner", async () => {
      (mockUserRepo.findById as any).mockResolvedValue(requesterAdmin);
      (mockCompanyRepo.findById as any).mockResolvedValue(companyDoc);

      expect(
        companyService.removeUserFromCompany("admin-1", "comp-1", "owner-id")
      ).rejects.toThrow(new AppError(400, "Cannot remove company owner"));
    });

    it("should successfully promote member to admin", async () => {
      (mockUserRepo.findById as any).mockImplementation((id: string) => {
        if (id === "admin-1") return Promise.resolve(requesterAdmin);
        if (id === "target-id")
          return Promise.resolve({ _id: "target-id", companyId: "comp-1", role: "user" });
        return Promise.resolve(null);
      });
      (mockCompanyRepo.findById as any).mockResolvedValue(companyDoc);

      await companyService.promoteUser("admin-1", "comp-1", "target-id");

      expect(mockUserRepo.update).toHaveBeenCalledWith("target-id", { role: "admin" });
    });

    it("should successfully remove user from company and reset their companyId & role", async () => {
      (mockUserRepo.findById as any).mockImplementation((id: string) => {
        if (id === "admin-1") return Promise.resolve(requesterAdmin);
        if (id === "target-id")
          return Promise.resolve({ _id: "target-id", companyId: "comp-1", role: "user" });
        return Promise.resolve(null);
      });
      (mockCompanyRepo.findById as any).mockResolvedValue(companyDoc);

      await companyService.removeUserFromCompany("admin-1", "comp-1", "target-id");

      expect(mockCompanyRepo.removeUser).toHaveBeenCalledWith("comp-1", "target-id");
      expect(mockUserRepo.update).toHaveBeenCalledWith("target-id", {
        companyId: undefined,
        role: "user",
      });
    });
  });

  describe("supplier companies", () => {
    const newCompany = { _id: new ObjectId(), name: "Kumaş" };

    beforeEach(() => {
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-1", role: "user" });
      (mockCompanyRepo.create as any).mockResolvedValue(newCompany);
    });

    it("opens a catalog-only supplier when chosen, and a normal company otherwise", async () => {
      await companyService.createCompany("user-1", "Kumaş");
      expect(mockSetSupplier).not.toHaveBeenCalled();

      mockSetSupplier.mockResolvedValue({ ...newCompany, isSupplier: true, catalogOnly: true });
      expect((await companyService.createCompany("user-1", "Kumaş", true, "Örnek Kumaş")).catalogOnly).toBe(true);
      expect(mockSetSupplier).toHaveBeenCalledWith(newCompany._id.toHexString(), true, true, "Örnek Kumaş");
    });

    it("still creates the company when the catalog cannot be opened", async () => {
      mockSetSupplier.mockRejectedValue(new Error("connection lost"));
      expect(await companyService.createCompany("user-1", "Kumaş", true)).toEqual(newCompany as any);
    });

    it("lets only the admin of a supplier change the view", async () => {
      const as = (role: string, isSupplier: boolean) => {
        (mockUserRepo.findById as any).mockResolvedValue({ _id: "u", companyId: "comp-1", role });
        (mockCompanyRepo.findById as any).mockResolvedValue({ ...newCompany, isSupplier });
      };
      as("user", true);
      await expect(companyService.updateCatalogOnly("u", false)).rejects.toMatchObject({ statusCode: 403 });
      as("admin", false);
      await expect(companyService.updateCatalogOnly("u", false)).rejects.toMatchObject({ statusCode: 403 });
      expect(mockCompanyRepo.update).not.toHaveBeenCalled();

      as("admin", true);
      (mockCompanyRepo.update as any).mockResolvedValue(newCompany);
      await companyService.updateCatalogOnly("u", false);
      expect(mockCompanyRepo.update).toHaveBeenCalledWith("comp-1", { catalogOnly: false });
      expect(mockCompanyRepo.bumpCatalogVersion).toHaveBeenCalledWith("comp-1");
    });
  });

  describe("updateDefaultVatRate", () => {
    it("sets the default VAT for an admin and clears it with null", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "admin-id", companyId: "comp-1", role: "admin" });
      (mockCompanyRepo.update as any).mockResolvedValue({ _id: new ObjectId(), name: "Firma" });

      await companyService.updateDefaultVatRate("admin-id", 0);
      expect(mockCompanyRepo.update).toHaveBeenLastCalledWith("comp-1", { defaultVatRate: 0 }, []);

      await companyService.updateDefaultVatRate("admin-id", null);
      expect(mockCompanyRepo.update).toHaveBeenLastCalledWith("comp-1", {}, ["defaultVatRate"]);
    });

    it("refuses a user who is not an admin", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "user-id", companyId: "comp-1", role: "user" });
      await expect(companyService.updateDefaultVatRate("user-id", 20)).rejects.toThrow(AppError);
      expect(mockCompanyRepo.update).not.toHaveBeenCalled();
    });
  });

  describe("leaveCompany", () => {
    it("should throw AppError(400) if user is the company owner", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "owner-id",
        companyId: "comp-1",
      });
      (mockCompanyRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        creatorUserId: "owner-id",
      });

      expect(companyService.leaveCompany("owner-id")).rejects.toThrow(
        new AppError(400, "Company owner cannot leave the company")
      );
    });

    it("should remove user from company if user is a normal member", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "member-id",
        companyId: "comp-1",
      });
      (mockCompanyRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        creatorUserId: "other-owner",
      });

      await companyService.leaveCompany("member-id");

      expect(mockCompanyRepo.removeUser).toHaveBeenCalledWith("comp-1", "member-id");
      expect(mockUserRepo.update).toHaveBeenCalledWith("member-id", {
        companyId: undefined,
        role: "user",
      });
    });
  });

  describe("deleteCompany", () => {
    it("should throw AppError(403) if requester is not the company owner", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "admin-not-owner",
        companyId: "comp-1",
      });
      (mockCompanyRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        creatorUserId: "real-owner",
      });

      expect(companyService.deleteCompany("admin-not-owner")).rejects.toThrow(
        new AppError(403, "Only the company owner can delete the company")
      );
      expect(mockDropCompanyDatabase).not.toHaveBeenCalled();
    });

    it("should reset all company members, drop tenant DB, and delete company doc when owner deletes", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "owner-id",
        companyId: "comp-1",
      });
      (mockCompanyRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        creatorUserId: "owner-id",
      });
      (mockUserRepo.findByCompanyId as any).mockResolvedValue([
        { _id: "owner-id" },
        { _id: "member-1" },
      ]);

      await companyService.deleteCompany("owner-id");

      expect(mockUserRepo.update).toHaveBeenCalledWith("owner-id", {
        companyId: undefined,
        role: "user",
      });
      expect(mockUserRepo.update).toHaveBeenCalledWith("member-1", {
        companyId: undefined,
        role: "user",
      });
      expect(mockDropCompanyDatabase).toHaveBeenCalledWith("comp-1");
      expect(mockCompanyRepo.delete).toHaveBeenCalledWith("comp-1");
      expect(mockInviteRepo.cancelOpenByCompanyId).toHaveBeenCalledWith("comp-1");
    });
  });

  describe("team edge cases", () => {
    it("getMyCompany returns null for a user without a company", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "u1", companyId: null });
      expect(await companyService.getMyCompany("u1")).toBeNull();
      expect(mockCompanyRepo.findById).not.toHaveBeenCalled();
    });

    it("getMyInvites hides invites of deleted companies", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "u1", phoneNumber: "+905551112233" });
      const liveId = new ObjectId();
      (mockInviteRepo.findPendingByPhone as any).mockResolvedValue([
        { _id: new ObjectId(), companyId: liveId.toHexString(), status: "pending" },
        { _id: new ObjectId(), companyId: new ObjectId().toHexString(), status: "pending" },
      ]);
      (mockCompanyRepo.findByIds as any).mockResolvedValue([{ _id: liveId, name: "Canlı Firma" }]);

      const invites = await companyService.getMyInvites("u1");
      expect(invites).toHaveLength(1);
      expect(invites[0]!.companyName).toBe("Canlı Firma");
    });

    it("a company admin cannot demote or remove a sudo who switched into the company", async () => {
      (mockUserRepo.findById as any).mockImplementation(async (id: string) =>
        id === "admin-1"
          ? { _id: "admin-1", companyId: "comp-1", role: "admin" }
          : { _id: "sudo-1", companyId: "comp-1", role: "sudo" },
      );
      (mockCompanyRepo.findById as any).mockResolvedValue({ _id: new ObjectId(), creatorUserId: "owner" });

      expect(companyService.demoteUser("admin-1", "comp-1", "sudo-1")).rejects.toThrow(
        new AppError(404, "Target user not found in company"),
      );
      expect(companyService.removeUserFromCompany("admin-1", "comp-1", "sudo-1")).rejects.toThrow(
        new AppError(404, "Target user not found in company"),
      );
      await Promise.resolve();
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });

    it("leaving a company keeps the sudo role", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({ _id: "sudo-1", companyId: "comp-1", role: "sudo" });
      (mockCompanyRepo.findById as any).mockResolvedValue({ _id: new ObjectId(), creatorUserId: "owner" });

      await companyService.leaveCompany("sudo-1");
      expect(mockUserRepo.update).toHaveBeenCalledWith("sudo-1", { companyId: undefined, role: "sudo" });
    });
  });

  describe("Logo Management (uploadCompanyLogo, deleteCompanyLogo, getCompanyLogo)", () => {
    it("should throw AppError(403) if user is neither admin nor owner when uploading logo", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "user-regular",
        companyId: "comp-1",
        role: "user",
      });
      (mockCompanyRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        creatorUserId: "different-owner",
      });

      expect(
        companyService.uploadCompanyLogo("user-regular", "comp-1", {})
      ).rejects.toThrow(new AppError(403, "Only admin or company owner can manage logo"));
    });

    it("should delete existing logo files from GridFS and upload new ones", async () => {
      (mockUserRepo.findById as any).mockResolvedValue({
        _id: "admin-1",
        companyId: "comp-1",
        role: "admin",
      });
      (mockCompanyRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        creatorUserId: "admin-1",
        logoOriginalFileId: "old-orig-id",
        logoMiniFileId: "old-mini-id",
      });
      (mockCompanyRepo.uploadLogoToGridFS as any)
        .mockResolvedValueOnce("new-orig-id")
        .mockResolvedValueOnce("new-mini-id");
      (mockCompanyRepo.update as any).mockResolvedValue({
        _id: new ObjectId(),
        logoOriginalFileId: "new-orig-id",
        logoMiniFileId: "new-mini-id",
      });

      const buffer = Buffer.from("image-data");
      const result = await companyService.uploadCompanyLogo("admin-1", "comp-1", {
        original: { filename: "logo.png", mimeType: "image/png", data: buffer },
        mini: { filename: "logo-mini.png", mimeType: "image/png", data: buffer },
      });

      expect(mockCompanyRepo.deleteLogoFromGridFS).toHaveBeenCalledWith("comp-1", "old-orig-id");
      expect(mockCompanyRepo.deleteLogoFromGridFS).toHaveBeenCalledWith("comp-1", "old-mini-id");
      expect(result.logoOriginalFileId?.toString()).toBe("new-orig-id");
    });

    it("should throw AppError(404) in getCompanyLogo if logo fileId does not exist", async () => {
      (mockCompanyRepo.findById as any).mockResolvedValue({
        _id: new ObjectId(),
        logoMiniFileId: null,
      });

      expect(companyService.getCompanyLogo("comp-1", "mini")).rejects.toThrow(
        new AppError(404, "Company logo (mini) not found")
      );
    });
  });
});

import {afterEach, beforeEach, describe, expect, it, mock, spyOn} from "bun:test";
import {AuthService, resetLoginThrottle} from "./auth.service";
import type {UserRepository} from "@/repositories/user.repository";
import type {UserCredentialsRepository} from "@/repositories/user-credentials.repository";
import type {CompanyInviteRepository} from "@/repositories/company-invite.repository";
import type {FIUser} from "@/types/user/fi_user";
import type {UserCredentials} from "@/types/user/user_credentials";
import {Timestamp} from "firebase-admin/firestore";
import * as firebaseConfig from "@/config/firebase";
import {CompanyRepository} from "@/repositories/company.repository";
import {CompanyService} from "./company.service";
import {logger} from "@/utils/logger";
import {verifyAuthToken} from "@/utils/jwt";
import {hashSecret} from "@/utils/password";

const IP = "188.119.44.246";

const makeUser = (over: Partial<FIUser> = {}): FIUser => ({
  _id: "user-1",
  phoneNumber: "+905551112233",
  name: "Ahmet",
  surname: "Yılmaz",
  role: "user",
  createdAt: Timestamp.now(),
  ...over,
});

describe("AuthService", () => {
  let service: AuthService;
  let userRepo: Record<string, ReturnType<typeof mock>>;
  let credRepo: Record<string, ReturnType<typeof mock>>;
  let inviteRepo: Record<string, ReturnType<typeof mock>>;
  let spies: { mockRestore: () => void }[] = [];

  beforeEach(() => {
    resetLoginThrottle();
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "error").mockImplementation(() => {});
    spyOn(logger, "warn").mockImplementation(() => {});

    userRepo = {
      create: mock(async (u: FIUser) => u),
      findById: mock(async () => null),
      findByPhoneNumber: mock(async () => null),
      findAllByPhoneNumber: mock(async () => []),
      update: mock(),
      delete: mock(async () => true),
    };
    credRepo = {
      findById: mock(async () => null),
      findByIds: mock(async () => []),
      setPassword: mock(async (id: string, passwordHash: string) => ({_id: id, passwordHash, tokenVersion: 1})),
      getOrCreate: mock(async (id: string) => ({_id: id, tokenVersion: 0})),
      setResetCode: mock(async () => {}),
      incrementResetAttempts: mock(async () => {}),
      clearResetCode: mock(async () => {}),
      delete: mock(async () => {}),
    };
    inviteRepo = {findPendingByPhone: mock(async () => []), releaseJoinRequests: mock(async () => 0)};

    service = new AuthService(
      userRepo as unknown as UserRepository,
      credRepo as unknown as UserCredentialsRepository,
      inviteRepo as unknown as CompanyInviteRepository,
    );
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    spies = [];
  });

  describe("register", () => {
    it("normalizes phone to +90, stores hashed password and creates the company", async () => {
      const createCompany = spyOn(CompanyService.prototype, "createCompany").mockResolvedValue({} as any);
      spies.push(createCompany);

      const result = await service.register({
        phoneNumber: "0555 111 22 33",
        name: "Ahmet",
        surname: "Yılmaz",
        password: "secret1",
        companyName: "Perde Ltd",
      });

      const created = userRepo.create!.mock.calls[0]![0] as FIUser;
      expect(created.phoneNumber).toBe("+905551112233");
      expect(created._id).toMatch(/^[0-9a-f]{24}$/);

      const [, hash] = credRepo.setPassword!.mock.calls[0]!;
      expect(hash).not.toBe("secret1");
      expect(await Bun.password.verify("secret1", hash as string)).toBe(true);

      expect(createCompany).toHaveBeenCalledWith(created._id, "Perde Ltd", undefined, undefined);
      expect(result.user.hasPassword).toBe(true);
      const payload = await verifyAuthToken(result.token);
      expect(payload.sub).toBe(created._id);
      expect(payload.tv).toBe(1);
    });

    it("passes the supplier choice on to the new company", async () => {
      const createCompany = spyOn(CompanyService.prototype, "createCompany").mockResolvedValue({} as any);
      spies.push(createCompany);
      await service.register({
        phoneNumber: "5551112233", name: "Ali", surname: "Veli", password: "secret1", companyName: "Kumaş", isSupplier: true, catalogName: "Örnek Kumaş",
      });
      expect(createCompany).toHaveBeenCalledWith(expect.any(String), "Kumaş", true, "Örnek Kumaş");
    });

    it("rejects an already registered phone number", async () => {
      userRepo.findByPhoneNumber!.mockResolvedValue(makeUser());
      expect(
        service.register({phoneNumber: "5551112233", name: "A1", surname: "B1", password: "secret1", companyName: "X"}),
      ).rejects.toMatchObject({statusCode: 409, code: "PHONE_NUMBER_ALREADY_EXISTS"});
    });

    it("requires a company name unless the phone has a pending invite", async () => {
      expect(
        service.register({phoneNumber: "5551112233", name: "Ali", surname: "Veli", password: "secret1"}),
      ).rejects.toMatchObject({code: "COMPANY_NAME_REQUIRED"});

      inviteRepo.findPendingByPhone!.mockResolvedValue([{_id: "inv"}]);
      const createCompany = spyOn(CompanyService.prototype, "createCompany");
      spies.push(createCompany);
      const result = await service.register({phoneNumber: "5551112233", name: "Ali", surname: "Veli", password: "secret1"});
      expect(result.token).toBeString();
      expect(createCompany).not.toHaveBeenCalled();
    });

    it("maps a duplicate-key race to 409", async () => {
      userRepo.create!.mockRejectedValue(Object.assign(new Error("dup"), {code: 11000}));
      expect(
        service.register({phoneNumber: "5551112233", name: "Ali", surname: "Veli", password: "secret1", companyName: "X"}),
      ).rejects.toMatchObject({statusCode: 409});
    });

    it("does not take the phone number when saving the password fails", async () => {
      credRepo.setPassword!.mockRejectedValue(new Error("connection lost"));
      await expect(
        service.register({phoneNumber: "5551112233", name: "Ali", surname: "Veli", password: "secret1", companyName: "Perde"}),
      ).rejects.toThrow("connection lost");
      expect(userRepo.create).not.toHaveBeenCalled();
    });

    it("removes the saved password when the user cannot be created", async () => {
      userRepo.create!.mockRejectedValue(new Error("connection lost"));
      await expect(
        service.register({phoneNumber: "5551112233", name: "Ali", surname: "Veli", password: "secret1", companyName: "Perde"}),
      ).rejects.toThrow("connection lost");
      expect(credRepo.delete).toHaveBeenCalledWith(credRepo.setPassword!.mock.calls[0]![0]);
    });

    it("rejects an invalid phone number", async () => {
      expect(
        service.register({phoneNumber: "12", name: "Ali", surname: "Veli", password: "secret1", companyName: "X"}),
      ).rejects.toMatchObject({code: "INVALID_PHONE_NUMBER"});
    });
  });

  describe("login", () => {
    const user = makeUser();
    let creds: UserCredentials;

    beforeEach(async () => {
      creds = {_id: user._id, passwordHash: await hashSecret("secret1"), tokenVersion: 3};
      userRepo.findAllByPhoneNumber!.mockResolvedValue([user]);
      credRepo.findByIds!.mockResolvedValue([creds]);
    });

    it("issues a JWT carrying the current token version", async () => {
      const result = await service.login("05551112233", "secret1", IP);
      expect(userRepo.findAllByPhoneNumber).toHaveBeenCalledWith("+905551112233");
      const payload = await verifyAuthToken(result.token);
      expect(payload).toMatchObject({sub: user._id, tv: 3});
      expect(result.user).toMatchObject({_id: user._id, hasPassword: true});
    });

    it("rejects a wrong password", async () => {
      expect(service.login("5551112233", "nope", IP)).rejects.toMatchObject({statusCode: 401, code: "INVALID_CREDENTIALS"});
    });

    it("rejects an unknown phone with the same error", async () => {
      userRepo.findAllByPhoneNumber!.mockResolvedValue([]);
      credRepo.findByIds!.mockResolvedValue([]);
      expect(service.login("5559998877", "secret1", IP)).rejects.toMatchObject({code: "INVALID_CREDENTIALS"});
    });

    it("tells a legacy (Firebase) user without password to get a code", async () => {
      credRepo.findByIds!.mockResolvedValue([]);
      expect(service.login("5551112233", "whatever", IP)).rejects.toMatchObject({statusCode: 403, code: "PASSWORD_NOT_SET"});
    });

    it("throttles after repeated failures", async () => {
      for (let i = 0; i < 10; i++) {
        await service.login("5551112233", "bad", IP).catch(() => {});
      }
      expect(service.login("5551112233", "secret1", IP)).rejects.toMatchObject({statusCode: 429});
    });

    it("lets the owner in while another network is locked out", async () => {
      for (let i = 0; i < 12; i++) {
        await service.login("5551112233", "bad", "66.249.88.160").catch(() => {});
      }
      expect(service.login("5551112233", "secret1", "66.249.88.161")).rejects.toMatchObject({code: "TOO_MANY_ATTEMPTS"});
      const result = await service.login("5551112233", "secret1", IP);
      expect(result.user._id).toBe(user._id);
    });

    it("picks the account that has a password when an old duplicate exists", async () => {
      const dup = makeUser({_id: "old-dup"});
      userRepo.findAllByPhoneNumber!.mockResolvedValue([dup, user]);
      const result = await service.login("5551112233", "secret1", IP);
      expect(result.user._id).toBe(user._id);
    });
  });

  describe("exchangeLegacyFirebaseToken", () => {
    it("turns a valid Firebase session into a JWT without a password", async () => {
      spies.push(spyOn(firebaseConfig, "verifyFirebaseToken").mockResolvedValue({uid: "fb-uid"} as any));
      userRepo.findById!.mockResolvedValue(makeUser({_id: "fb-uid"}));

      const result = await service.exchangeLegacyFirebaseToken("fb-token");

      expect(credRepo.getOrCreate!.mock.calls[0]![0]).toBe("fb-uid");
      expect(result.user.hasPassword).toBe(false);
      expect((await verifyAuthToken(result.token)).sub).toBe("fb-uid");
    });

    it("fails for an invalid Firebase token", async () => {
      spies.push(spyOn(firebaseConfig, "verifyFirebaseToken").mockRejectedValue(new Error("bad")));
      expect(service.exchangeLegacyFirebaseToken("x")).rejects.toMatchObject({code: "LEGACY_TOKEN_INVALID"});
    });

    it("fails when the Firebase user never finished registration", async () => {
      spies.push(spyOn(firebaseConfig, "verifyFirebaseToken").mockResolvedValue({uid: "ghost"} as any));
      expect(service.exchangeLegacyFirebaseToken("x")).rejects.toMatchObject({code: "LEGACY_USER_NOT_FOUND"});
    });
  });

  describe("changePassword", () => {
    beforeEach(() => {
      userRepo.findById!.mockResolvedValue(makeUser());
    });

    it("lets a migrated user without password set one without the current password", async () => {
      credRepo.findById!.mockResolvedValue({_id: "user-1", tokenVersion: 0});
      const result = await service.changePassword("user-1", {newPassword: "newpass"});
      expect(credRepo.setPassword).toHaveBeenCalled();
      expect(result.user.hasPassword).toBe(true);
    });

    it("requires the correct current password when one exists", async () => {
      credRepo.findById!.mockResolvedValue({_id: "user-1", tokenVersion: 1, passwordHash: await hashSecret("oldpass")});
      expect(service.changePassword("user-1", {newPassword: "newpass"})).rejects.toMatchObject({code: "INVALID_CURRENT_PASSWORD"});
      expect(service.changePassword("user-1", {currentPassword: "wrong", newPassword: "newpass"})).rejects.toMatchObject({
        code: "INVALID_CURRENT_PASSWORD",
      });
      const ok = await service.changePassword("user-1", {currentPassword: "oldpass", newPassword: "newpass"});
      expect(ok.token).toBeString();
    });
  });

  describe("password reset codes", () => {
    it("creates a 6-digit code and stores only its hash", async () => {
      userRepo.findById!.mockResolvedValue(makeUser());
      const {code, expiresAt} = await service.createPasswordResetCode("sudo-1", "user-1");

      expect(code).toMatch(/^\d{6}$/);
      expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
      const stored = credRepo.setResetCode!.mock.calls[0]![1] as any;
      expect(stored.codeHash).not.toBe(code);
      expect(stored).toMatchObject({attempts: 0, createdBy: "sudo-1"});
    });

    it("sets the password with a valid code", async () => {
      const user = makeUser();
      userRepo.findAllByPhoneNumber!.mockResolvedValue([user]);
      credRepo.findByIds!.mockResolvedValue([
        {_id: user._id, tokenVersion: 0, resetCode: {codeHash: await hashSecret("123456"), expiresAt: new Date(Date.now() + 60_000), attempts: 0}},
      ]);

      const result = await service.resetPasswordWithCode({phoneNumber: "5551112233", code: "123456", newPassword: "newpass"});

      expect(credRepo.setPassword!.mock.calls[0]![0]).toBe(user._id);
      expect(result.token).toBeString();
    });

    it("rejects a wrong code and counts the attempt", async () => {
      const user = makeUser();
      userRepo.findAllByPhoneNumber!.mockResolvedValue([user]);
      credRepo.findByIds!.mockResolvedValue([
        {_id: user._id, tokenVersion: 0, resetCode: {codeHash: await hashSecret("123456"), expiresAt: new Date(Date.now() + 60_000), attempts: 0}},
      ]);

      expect(service.resetPasswordWithCode({phoneNumber: "5551112233", code: "000000", newPassword: "newpass"})).rejects.toMatchObject({
        code: "INVALID_RESET_CODE",
      });
      await Bun.sleep(0);
      expect(credRepo.setPassword).not.toHaveBeenCalled();
    });

    it("rejects expired or exhausted codes", async () => {
      const user = makeUser();
      userRepo.findAllByPhoneNumber!.mockResolvedValue([user]);
      credRepo.findByIds!.mockResolvedValue([
        {_id: user._id, tokenVersion: 0, resetCode: {codeHash: await hashSecret("123456"), expiresAt: new Date(Date.now() - 1), attempts: 0}},
      ]);
      expect(service.resetPasswordWithCode({phoneNumber: "5551112233", code: "123456", newPassword: "newpass"})).rejects.toMatchObject({
        code: "INVALID_RESET_CODE",
      });

      credRepo.findByIds!.mockResolvedValue([
        {_id: user._id, tokenVersion: 0, resetCode: {codeHash: await hashSecret("123456"), expiresAt: new Date(Date.now() + 60_000), attempts: 5}},
      ]);
      expect(service.resetPasswordWithCode({phoneNumber: "5551112233", code: "123456", newPassword: "newpass"})).rejects.toMatchObject({
        code: "INVALID_RESET_CODE",
      });
    });
  });

  describe("deleteAccount", () => {
    it("removes a member from the company and deletes user + credentials", async () => {
      userRepo.findById!.mockResolvedValue(makeUser({_id: "m", companyId: "c1"}));
      const findCompany = spyOn(CompanyRepository.prototype, "findById").mockResolvedValue({creatorUserId: "owner"} as any);
      const removeUser = spyOn(CompanyRepository.prototype, "removeUser").mockResolvedValue(true as any);
      spies.push(findCompany, removeUser);

      await service.deleteAccount("m");

      expect(removeUser).toHaveBeenCalledWith("c1", "m");
      expect(inviteRepo.releaseJoinRequests).toHaveBeenCalledWith("m");
      expect(userRepo.delete).toHaveBeenCalledWith("m");
      expect(credRepo.delete).toHaveBeenCalledWith("m");
    });

    it("deletes the company first when the user is its owner", async () => {
      userRepo.findById!.mockResolvedValue(makeUser({_id: "owner", companyId: "c1"}));
      const findCompany = spyOn(CompanyRepository.prototype, "findById").mockResolvedValue({creatorUserId: "owner"} as any);
      const deleteCompany = spyOn(CompanyService.prototype, "deleteCompany").mockResolvedValue(undefined);
      spies.push(findCompany, deleteCompany);

      await service.deleteAccount("owner");

      expect(deleteCompany).toHaveBeenCalledWith("owner");
      expect(userRepo.delete).toHaveBeenCalledWith("owner");
    });

    it("404s for a missing user", async () => {
      expect(service.deleteAccount("nobody")).rejects.toMatchObject({statusCode: 404});
    });
  });
});

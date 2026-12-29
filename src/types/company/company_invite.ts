import {z} from "zod";
import {timestampSchema} from "@/types/timestamp";
import {phoneNumberSchema} from "@/types/phone_number";
import {ObjectId} from "mongodb";

/** `awaiting_approval`: davetli kabul etti, firma yöneticisinin onayını bekliyor (onaylanana kadar firmaya bağlı değildir) */
export const companyInviteStatusSchema = z.enum(["pending", "awaiting_approval", "accepted", "rejected", "cancelled"]);
export type CompanyInviteStatus = z.infer<typeof companyInviteStatusSchema>;

export const companyInviteSchema = z.object({
  _id: z.custom<ObjectId>().optional(),
  companyId: z.string(), // hex string of Company._id
  invitedPhoneNumber: phoneNumberSchema,
  invitedUserId: z.string(),
  inviterUserId: z.string(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema.optional(),
  status: companyInviteStatusSchema,
  companyName: z.string().optional(),
  // Daveti kabul edip onay bekleyen hesap; yalnızca `awaiting_approval` ve sonrasında dolu
  joinUserId: z.string().optional(),
  joinRequestedAt: timestampSchema.optional(),
});

export type CompanyInvite = z.infer<typeof companyInviteSchema>;

/** Yöneticinin gördüğü katılma isteği */
export type JoinRequest = {
  _id: string;
  name: string;
  surname: string;
  phoneNumber: string;
};

/** Onay bekleyen kullanıcının kendi isteği */
export type MyJoinRequest = {
  _id: string;
  companyName: string;
  requestedAt: CompanyInvite["createdAt"];
};

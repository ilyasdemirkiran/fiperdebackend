import {describe, expect, it} from "bun:test";
import {sign} from "hono/jwt";
import {signAttachmentLink, verifyAttachmentLink} from "./attachment-link";
import {signAuthToken, verifyAuthToken} from "./jwt";

describe("attachment links", () => {
  it("round-trips attachment and company", async () => {
    const {token, expiresAt} = await signAttachmentLink("att-1", "comp-1");
    const payload = await verifyAttachmentLink(token);
    expect(payload?.aid).toBe("att-1");
    expect(payload?.cid).toBe("comp-1");
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 50 * 60 * 1000);
  });

  it("rejects an expired link", async () => {
    const {token} = await signAttachmentLink("att-1", "comp-1", -10);
    expect(await verifyAttachmentLink(token)).toBeNull();
  });

  it("rejects a tampered link", async () => {
    const {token} = await signAttachmentLink("att-1", "comp-1");
    const [h, p, s] = token.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({typ: "vendor-attachment", aid: "att-1", cid: "other", exp: 9999999999})).toString("base64url");
    expect(await verifyAttachmentLink(`${h}.${forgedPayload}.${s}`)).toBeNull();
    expect(await verifyAttachmentLink(`${h}.${p}.${s}x`)).toBeNull();
  });

  it("rejects a link signed with another secret", async () => {
    const token = await sign({typ: "vendor-attachment", aid: "a", cid: "c", exp: Math.floor(Date.now() / 1000) + 60}, "x".repeat(40), "HS256");
    expect(await verifyAttachmentLink(token)).toBeNull();
  });

  it("does not accept a session token as an attachment link", async () => {
    expect(await verifyAttachmentLink(await signAuthToken("user-1", 0))).toBeNull();
  });

  it("is not accepted as a session token", async () => {
    const {token} = await signAttachmentLink("att-1", "comp-1");
    expect(verifyAuthToken(token)).rejects.toThrow();
  });

  it("rejects garbage", async () => {
    expect(await verifyAttachmentLink("abc")).toBeNull();
  });
});

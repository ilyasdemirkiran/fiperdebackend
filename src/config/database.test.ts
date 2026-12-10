import {describe, expect, it} from "bun:test";
import {isValidCompanyId} from "./database";

describe("isValidCompanyId", () => {
  it.each(["6a76d8d32b19d9a2fcfbad70", "6A76D8D32B19D9A2FCFBAD70"])("accepts %s", (id) => {
    expect(isValidCompanyId(id)).toBe(true);
  });

  it.each([undefined, null, "", "undefined", "null", "sudo", "Xy12_ab-9", "a/b", "a.b", "6a76d8d32b19d9a2fcfbad7", "x".repeat(65), 42])(
    "rejects %p so no request falls into a shared tenant database",
    (id) => {
      expect(isValidCompanyId(id)).toBe(false);
    },
  );
});

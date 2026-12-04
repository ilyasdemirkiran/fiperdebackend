export const PASSWORD_MIN_LENGTH = 6;
export const PASSWORD_MAX_LENGTH = 128;

export function hashSecret(plain: string): Promise<string> {
  return Bun.password.hash(plain, {algorithm: "argon2id"});
}

export async function verifySecret(plain: string, hash: string): Promise<boolean> {
  try {
    return await Bun.password.verify(plain, hash);
  } catch {
    return false;
  }
}

/** 6 haneli, kriptografik olarak rastgele sayısal kod */
export function generateNumericCode(length = 6): string {
  const bytes = crypto.getRandomValues(new Uint32Array(length));
  return Array.from(bytes, (b) => (b % 10).toString()).join("");
}

/**
 * Kimlik bilgileri `users`'tan ayrı tutulur: kullanıcı dokümanları birçok endpoint'te
 * olduğu gibi döndürülüyor, hash/kod bu sayede hiçbir yanıta sızmaz.
 * _id = users._id (eski kullanıcılarda Firebase uid, yenilerde ObjectId hex).
 */
export type PasswordResetCode = {
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  createdBy: string;
  createdAt: Date;
};

export type UserCredentials = {
  _id: string;
  passwordHash?: string;
  /** JWT'deki `tv` ile eşleşmeli; şifre değişince artar → eski oturumlar düşer */
  tokenVersion: number;
  passwordUpdatedAt?: Date;
  resetCode?: PasswordResetCode | null;
  /** Eski Firebase oturumu JWT'ye çevrildiğinde */
  migratedFromFirebaseAt?: Date;
};

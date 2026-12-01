import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Encrypts short secrets (GitHub tokens) for storage. */
export interface Sealer {
  seal(plain: string): Buffer;
  /** @throws when the data was tampered with or sealed under another key. */
  open(sealed: Buffer): string;
}

/**
 * AES-256-GCM with a random 12-byte IV per value; output is `iv | tag | ciphertext`.
 * @throws When the key is not 32 bytes.
 */
export function createSealer(key: Buffer): Sealer {
  if (key.length !== 32) throw new Error("FOCAL_SECRET_KEY must be 32 bytes");
  return {
    seal(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    open(sealed) {
      const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

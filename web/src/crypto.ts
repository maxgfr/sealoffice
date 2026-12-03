// SPDX-License-Identifier: AGPL-3.0-only
// Typed view of the seal-crypto wasm module (crates/seal-crypto): pqbox
// (suite pqbox-max) for every key, sealed box, passphrase file and AEAD,
// plus Office Agile encryption.

/** A vault or document key (pqbox-max KEM secret key). Its secret stays inside wasm; call `free()` when done. */
export interface SealIdentity {
  /** The public key, base64. */
  recipient(): string;
  /** The secret key as text (standard base64 of the pqbox key, what `pqbox open --key` reads). */
  secret_key(): string;
  /** The secret key encrypted with a passphrase (Argon2id, then pqbox AEAD). */
  wrap(passphrase: string): Uint8Array;
  /** The secret key encrypted under a key derived from a passkey's 32-byte PRF output. */
  wrap_with_prf(prf: Uint8Array): Uint8Array;
  /** Seals to this key's own public key (pqbox sealed box). */
  encrypt(plain: Uint8Array): Uint8Array;
  decrypt(ct: Uint8Array): Uint8Array;
  free(): void;
}

export interface SealCrypto {
  Identity: {
    generate(): SealIdentity;
    unlock(wrapped: Uint8Array, passphrase: string): SealIdentity;
    unlock_with_prf(wrapped: Uint8Array, prf: Uint8Array): SealIdentity;
    /** Parses the text form of a secret key (base64 of the pqbox key). */
    from_secret_key(key: string): SealIdentity;
  };
  encrypt_to(recipient: string, plain: Uint8Array): Uint8Array;
  encrypt_passphrase(plain: Uint8Array, passphrase: string): Uint8Array;
  decrypt_passphrase(ct: Uint8Array, passphrase: string): Uint8Array;
  /** A fresh random 256-bit key. */
  generate_key(): Uint8Array;
  encrypt_with_key(key: Uint8Array, plain: Uint8Array, aad: Uint8Array): Uint8Array;
  decrypt_with_key(key: Uint8Array, ct: Uint8Array, aad: Uint8Array): Uint8Array;
  /** Data sealed to a key (pqbox sealed box). */
  is_sealed_box(bytes: Uint8Array): boolean;
  /** Data encrypted with a passphrase. */
  is_passphrase_file(bytes: Uint8Array): boolean;
  office_is_encrypted(bytes: Uint8Array): boolean;
  office_decrypt(bytes: Uint8Array, password: string): Uint8Array;
  office_protect(pkg: Uint8Array, password: string): Uint8Array;
  sha256_hex(bytes: Uint8Array): string;
}

interface SealModule extends SealCrypto {
  default(init: { module_or_path: URL }): Promise<unknown>;
}

/** The extension of files sealoffice encrypts (a pqbox sealed box or a passphrase file). */
export const ENCRYPTED_EXTENSION = 'pqb';

/** Loads the wasm served next to the page at `./pkg/seal/`. */
export async function loadCrypto(): Promise<SealCrypto> {
  const base = new URL('./pkg/seal/', location.href);
  const mod: SealModule = await import(new URL('seal_crypto.js', base).href);
  await mod.default({ module_or_path: new URL('seal_crypto_bg.wasm', base) });
  return mod;
}

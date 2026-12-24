// SPDX-License-Identifier: AGPL-3.0-only
// Turns a file from disk (plain, Office-encrypted or sealoffice-encrypted) into plain document bytes.
import { ENCRYPTED_EXTENSION, type SealCrypto } from './crypto';
import { parseRecoveryKey } from './vault';

/** Extensions the editor opens. */
export const DOCUMENT_EXTENSIONS = [
  'docx', 'docm', 'dotx', 'dotm',
  'xlsx', 'xlsm', 'xltx', 'xltm', 'csv',
  'pptx', 'pptm', 'ppsx', 'ppsm', 'potx', 'potm',
] as const;

export const ACCEPT = [...DOCUMENT_EXTENSIONS, ENCRYPTED_EXTENSION].map((e) => `.${e}`).join(',');

export interface NamedBytes {
  name: string;
  bytes: Uint8Array;
}

/** `passphrase`: a sealoffice passphrase file; `sealed`: a pqbox sealed box, opened with a secret key. */
export type FileKind = 'passphrase' | 'sealed' | 'office-encrypted' | 'zip' | 'unknown';

/** What a file holds, judged from its bytes. */
export function detect(bytes: Uint8Array, seal: SealCrypto): FileKind {
  if (seal.is_passphrase_file(bytes)) return 'passphrase';
  if (seal.is_sealed_box(bytes)) return 'sealed';
  if (seal.office_is_encrypted(bytes)) return 'office-encrypted';
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'zip';
  return 'unknown';
}

/**
 * Whether `bytes` is a zip package with its end: Office files are, and one cut
 * short (a download that stopped) has its start but not its directory, which
 * comes last, before a comment of at most 65535 bytes.
 */
export function isWholePackage(bytes: Uint8Array): boolean {
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) return false;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 0xffff; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) return true;
  }
  return false;
}

/** Throws when `file` cannot be the document its name says; the editor would open nothing. */
export function checkDocument({ name, bytes }: NamedBytes): void {
  if (extension(name) === 'csv' || isWholePackage(bytes)) return;
  throw new Error(`"${name}" is damaged or incomplete, or it is not a ${extension(name)} file`);
}

export function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export function isDocumentName(name: string): boolean {
  return (DOCUMENT_EXTENSIONS as readonly string[]).includes(extension(name));
}

/**
 * `name` without the encrypted-file extension, if it has one. A browser numbers
 * a second download before the last extension: "a.docx (1).pqb" is "a (1).docx".
 */
export function withoutEncryptedExtension(name: string): string {
  if (extension(name) !== ENCRYPTED_EXTENSION) return name;
  const inner = name.slice(0, -(ENCRYPTED_EXTENSION.length + 1));
  const numbered = /^(.+)(\.[a-z]+)( ?\(\d+\)|[ -]\d+)$/i.exec(inner);
  const document = numbered && `${numbered[1]}${numbered[3]}${numbered[2]}`;
  return document && isDocumentName(document) ? document : inner;
}

/** An imported document; `officePassword` is set when the file was Office-protected. */
export interface ImportedFile extends NamedBytes {
  officePassword?: string;
}

/** What a secret prompt asks for. */
export type SecretKind = 'office-password' | 'passphrase' | 'secret-key';

/** Asks the user for a secret; null means cancelled. */
export type AskSecret = (request: { kind: SecretKind; fileName: string }) => Promise<string | null>;

/**
 * Decrypts `file` as needed and checks the editor can open it.
 * Resolves to null when the user cancels a prompt.
 */
export async function importFile(file: NamedBytes, seal: SealCrypto, ask: AskSecret): Promise<ImportedFile | null> {
  let { name, bytes } = file;
  const kind = detect(bytes, seal);
  if (/\.tar( ?\(\d+\))?\.pqb$/i.test(name)) {
    throw new Error(`"${name}" is a backup of a library: use "Restore a backup…" in Settings`);
  }
  if (kind === 'passphrase' || kind === 'sealed') {
    const secret = await ask({ kind: kind === 'sealed' ? 'secret-key' : 'passphrase', fileName: name });
    if (secret === null) return null;
    bytes = decryptFile(bytes, secret, seal);
    name = withoutEncryptedExtension(name);
  }
  if (!isDocumentName(name)) {
    throw new Error(`"${name}" is not a supported document (${DOCUMENT_EXTENSIONS.map((e) => `.${e}`).join(', ')})`);
  }
  if (detect(bytes, seal) === 'office-encrypted') {
    const password = await ask({ kind: 'office-password', fileName: name });
    if (password === null) return null;
    return { name, bytes: seal.office_decrypt(bytes, password), officePassword: password };
  }
  checkDocument({ name, bytes });
  return { name, bytes };
}

/**
 * Opens a sealoffice-encrypted file: `secret` is the passphrase of a
 * passphrase file, or the secret key (or recovery key file text) of a sealed box.
 */
export function decryptFile(bytes: Uint8Array, secret: string, seal: SealCrypto): Uint8Array {
  if (seal.is_passphrase_file(bytes)) return seal.decrypt_passphrase(bytes, secret);
  if (!seal.is_sealed_box(bytes)) throw new Error('not a sealoffice encrypted file');
  const identity = seal.Identity.from_secret_key(parseRecoveryKey(secret) ?? secret.trim());
  try {
    return identity.decrypt(bytes);
  } finally {
    identity.free();
  }
}

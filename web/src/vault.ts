// SPDX-License-Identifier: AGPL-3.0-only
// The encrypted document vault (the library). Documents and the index only
// ever reach the store as pqbox sealed boxes (suite pqbox-max, see
// crates/seal-crypto); the library key itself is either
//   identity.key     the vault key in the clear (an unprotected library), or
//   identity.pqb     the vault key, encrypted with the passphrase (Argon2id, then pqbox AEAD)
//   index.pqb        JSON list of DocEntry, sealed to the vault key
//   passkey.json     optional, plaintext: the passkey's credential id and PRF salt
//   identity.passkey.pqb  optional: the vault key, encrypted under a key
//                      derived (HKDF-SHA-256) from the passkey's PRF output
//   docs/<id>.<n>.pqb  each document version, sealed to the vault key; a
//                      write stores a new blob, then the index; the old blob
//                      becomes a version, and past MAX_VERSIONS one is dropped (`thinned`);
//                      a locked document's blobs are sealed to its own key,
//                      which the index keeps wrapped by the document passphrase
//   index.pqb.next, identity.pqb.next  a new library key being committed
//                      (`protect`, `changePassphrase`); the identity is
//                      written last, so its presence means commit
//   new-key.json       plaintext, no secret: a new library key was drawn and
//                      its recovery form not shown yet (`unseenKey`); a
//                      version that does not know the file leaves it alone
//   sync-key.pqb       once a storage of the user's own is set up (sync.ts): the
//                      key of what localkeep keeps in this browser, sealed to
//                      the key of a protected library; sync-key.pqb.next is the
//                      same for a new library key, written before its commit
import type { BackupDoc } from './backup';
import type { SealCrypto, SealIdentity } from './crypto';
import type { BlobStore } from './store';

export interface DocEntry {
  id: string;
  name: string;
  /** Plaintext size in bytes. */
  size: number;
  /** Milliseconds since the epoch. */
  created: number;
  /** When the bytes last changed; a new name or folder leaves it. */
  modified: number;
  /** SHA-256 of the stored ciphertext, checked before every read. */
  sha256: string;
  /** Store key of the current ciphertext. */
  blob: string;
  /** One-level folder name; absent at the top level. */
  folder?: string;
  /** Password of the Office file this was imported from, offered again on export. */
  officePassword?: string;
  /** Earlier versions, newest first, at most MAX_VERSIONS. */
  versions: VersionEntry[];
  /** Present on a locked document: its key, encrypted with the document passphrase (base64). */
  lock?: { wrapped: string };
}

/** A previous version of a document, kept by copy-on-write. */
export interface VersionEntry {
  blob: string;
  sha256: string;
  size: number;
  /** When this version was written. */
  modified: number;
}

/** Fields `write` keeps or sets besides the bytes. */
export interface DocMeta {
  folder?: string;
  officePassword?: string;
  /** Dates of a document that comes from a backup; now by default. */
  created?: number;
  modified?: number;
  /** Of a new document that comes from a backup: the one it had, when no other has it here. */
  id?: string;
}

export const MAX_VERSIONS = 10;
/** Versions that all fit in this much time are one edit: the oldest goes first. */
const ONE_EDIT_MS = 60_000;
const INDEX_VERSION = 2;

const IDENTITY_KEY = 'identity.pqb';
const PLAIN_IDENTITY_KEY = 'identity.key';
const INDEX_KEY = 'index.pqb';
const NEXT_IDENTITY_KEY = 'identity.pqb.next';
const NEXT_INDEX_KEY = 'index.pqb.next';
const PASSKEY_INFO_KEY = 'passkey.json';
const PASSKEY_IDENTITY_KEY = 'identity.passkey.pqb';
const NEW_KEY_NOTICE = 'new-key.json';
const SYNC_KEY = 'sync-key.pqb';
const NEXT_SYNC_KEY = 'sync-key.pqb.next';

/** How the library got its key: protected for the first time, or its passphrase changed. */
export type KeyChange = 'protected' | 'changed';

/** What the browser needs to ask the passkey for its PRF output; not secret. */
export interface PasskeyInfo {
  /** base64url credential id. */
  credentialId: string;
  /** base64url PRF salt (`eval.first`). */
  salt: string;
}
const DOCS_PREFIX = 'docs/';
const DOC_SUFFIX = '.pqb';
const docKey = (id: string): string => `${DOCS_PREFIX}${id}.${randomHex()}.pqb`;

/** Where the library stands: none yet, open (key in the clear) or protected by a passphrase. */
export type LibraryState = 'none' | 'open' | 'protected';

export class VaultLockedError extends Error {
  constructor() {
    super('the vault is locked');
  }
}

/**
 * A new library key is decided but not in place yet, most often for lack of
 * storage: the library opens once `resumeCommit` gets through.
 */
export class UnfinishedCommitError extends Error {
  constructor(cause: unknown) {
    super(
      `the change of the library key could not be finished (${isStorageFull(cause) ? 'storage is full' : errorText(cause)}). ` +
      'Your documents are intact. Free some space on this device, then reload this page: it finishes the change, and the library ' +
      'opens with the new passphrase. Do not clear the data of this site: that would delete the library', { cause });
  }
}

/**
 * The stored library has another key than this one, or is about to: another tab
 * changed it. An index written with this key would leave a library that the new
 * passphrase cannot open.
 */
export class LibraryReplacedError extends Error {
  constructor() {
    super('the library was changed in another tab, so nothing was saved here. Download this document if you need what is in it, then reload the page');
  }
}

/** A stored document whose bytes are gone or altered; the others are fine. */
export class DamagedDocError extends Error {}

/** The document is no longer the one that the user agreed to delete, or to replace. */
export class ChangedDocError extends Error {}

/** A locked document whose key is not in memory; `openDoc` first. */
export class DocLockedError extends Error {
  constructor() {
    super('this document is locked');
  }
}

export class Vault {
  private identity: SealIdentity | null = null;
  private protectedLibrary = false;
  /** Keys of the locked documents opened since the last lock, by document id. */
  private docKeys = new Map<string, SealIdentity>();
  private entries: DocEntry[] = [];
  /** The locked documents a sync deleted, without contents: one still on screen is only saved again with its lock. */
  private readonly lockedGone = new Map<string, DocEntry>();
  /** Whether the index just loaded was an older format, to rewrite as the current one. */
  private migrated = false;
  private queue: Promise<unknown> = Promise.resolve();
  /** Called once a document, its name, its folder or its lock was changed here, but by `replaceWhole`. */
  onChange: (() => void) | null = null;

  constructor(
    private readonly store: BlobStore,
    private readonly seal: SealCrypto,
  ) {}

  get unlocked(): boolean {
    return this.identity !== null;
  }

  get isProtected(): boolean {
    return this.protectedLibrary;
  }

  async exists(): Promise<boolean> {
    return (await this.store.get(IDENTITY_KEY)) !== null || (await this.store.get(PLAIN_IDENTITY_KEY)) !== null;
  }

  /** The library's state, after finishing a change of key a crash interrupted. */
  state(): Promise<LibraryState> {
    return this.serial(async () => {
      await this.resumeCommit();
      if ((await this.store.get(IDENTITY_KEY)) !== null) return 'protected';
      if ((await this.store.get(PLAIN_IDENTITY_KEY)) !== null) return 'open';
      return 'none';
    });
  }

  /** Creates a library whose key is kept in the clear, and opens it. */
  createUnprotected(): Promise<void> {
    return this.serial(async () => {
      if (await this.exists()) throw new Error('a vault already exists');
      await this.clearRemains();
      const identity = this.seal.Identity.generate();
      try {
        await this.store.put(PLAIN_IDENTITY_KEY, new TextEncoder().encode(secretKey(identity)));
        this.replaceIdentity(identity);
        this.protectedLibrary = false;
        this.entries = [];
        await this.saveIndex();
      } catch (error) {
        this.lock();
        throw error;
      }
    });
  }

  /** Opens an unprotected library; no passphrase, no Argon2id. */
  openUnprotected(): Promise<void> {
    return this.serial(async () => {
      await this.resumeCommit();
      if ((await this.store.get(IDENTITY_KEY)) !== null) throw new Error('this library is protected');
      const raw = await this.store.get(PLAIN_IDENTITY_KEY);
      if (!raw) throw new Error('no vault here');
      const identity = this.seal.Identity.from_secret_key(new TextDecoder().decode(raw));
      await this.openWith(identity, false);
      // Left by a version that does not know it: this key in the clear would open it.
      await this.dropSyncKey();
    });
  }

  /**
   * Protects an unprotected library with `passphrase`: a new key replaces the
   * one that was in the clear (see `rekey`). Resolves to the new key's
   * recovery form (see `recoveryKeyFile`).
   */
  protect(passphrase: string): Promise<string> {
    return this.serial(async () => {
      const old = this.requireIdentity();
      if (this.protectedLibrary) throw new Error('the library is already protected');
      if (passphrase.length === 0) throw new Error('empty passphrase');
      return this.rekey(old, passphrase);
    });
  }

  /**
   * Replaces the library key `old` with a new one wrapped by `passphrase`:
   * every document and version not under a document lock is encrypted again
   * for it, then the new key and index are committed (`resumeCommit`), so that
   * a crash at any step leaves one whole library: the old one, or the new one.
   * A failure before the commit removes what was written; a `lock` before it
   * stops the change. Resolves to the new key's recovery form.
   */
  private async rekey(old: SealIdentity, passphrase: string): Promise<string> {
    // `lock` is not queued: it empties `this.entries` at any await, and an index made from that would drop every document.
    const checkOpen = (): void => {
      if (this.identity !== old) throw new VaultLockedError();
    };
    checkOpen();
    const before = this.entries;
    const next = this.seal.Identity.generate();
    const entries: DocEntry[] = [];
    // Once the new identity is written the commit is decided: a later failure closes the vault.
    let step: 'preparing' | 'committing' | 'decided' = 'preparing';
    try {
      for (const entry of before) {
        entries.push(entry.lock ? copyEntry(entry) : await this.reencrypt(entry, old, next));
        checkOpen();
      }
      const json = JSON.stringify({ version: INDEX_VERSION, docs: entries });
      const syncKey = await this.openSyncKey(old);
      checkOpen();
      if (syncKey) await this.store.put(NEXT_SYNC_KEY, next.encrypt(syncKey));
      // Before the commit, which it must not miss; without one it names a key the library does not have.
      const notice = { key: this.keyId(next), change: this.protectedLibrary ? 'changed' : 'protected' };
      await this.store.put(NEW_KEY_NOTICE, new TextEncoder().encode(JSON.stringify(notice)));
      await this.store.put(NEXT_INDEX_KEY, next.encrypt(new TextEncoder().encode(json)));
      checkOpen();
      step = 'committing';
      await this.store.put(NEXT_IDENTITY_KEY, next.wrap(passphrase));
      step = 'decided';
      await this.resumeCommit();
    } catch (error) {
      next.free();
      if (step === 'decided') {
        // The old key must not write again: reopening finishes the commit.
        this.lock();
        throw new Error(`the new passphrase is set, but ${errorText(error)}`, { cause: error });
      }
      const locked = this.identity !== old;
      await this.undoRekey(before, step === 'committing');
      if (locked) throw new VaultLockedError(); // not the error of using a freed key
      if (!isStorageFull(error)) throw error;
      throw new Error('not enough storage to encrypt every document again (it takes as much free space as the library itself). ' +
        'Nothing was changed: free some space, then try again', { cause: error });
    }
    const key = secretKey(next);
    if (this.identity === old) {
      this.replaceIdentity(next);
      this.protectedLibrary = true;
      this.entries = entries;
      // The copy the old key opens goes now; else when the key is next asked for.
      await this.openSyncKey(next).catch((error: unknown) => console.warn('could not replace the key of the sync:', error));
    } else {
      next.free(); // Locked since the commit: it stays locked, under the new passphrase.
    }
    await this.sweepOrphans(entries);
    return key;
  }

  /** Removes what a refused `rekey` wrote, leaving the documents `before` as they were. */
  private async undoRekey(before: DocEntry[], committing: boolean): Promise<void> {
    try {
      // First: a failed write may still have reached the store, and this file alone decides the commit.
      if (committing) await this.store.delete(NEXT_IDENTITY_KEY);
    } catch (error) {
      console.warn('could not undo the change of library key; the next opening settles it:', error);
      this.lock(); // It may be committed there: the old key must not write again.
      return;
    }
    try {
      await this.store.delete(NEXT_INDEX_KEY);
      await this.store.delete(NEW_KEY_NOTICE);
      await this.sweepOrphans(before);
    } catch (error) {
      console.warn('could not clean up after the change of library key; the next opening does it:', error);
    }
  }

  /** Stores the library key in the clear again, after checking `passphrase`; removes the passkey. */
  unprotect(passphrase: string): Promise<void> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      if (!this.protectedLibrary) throw new Error('the library is not protected');
      const wrapped = await this.store.get(IDENTITY_KEY);
      if (!wrapped) throw new Error('no vault here');
      this.seal.Identity.unlock(wrapped, passphrase).free();
      await this.store.put(PLAIN_IDENTITY_KEY, new TextEncoder().encode(secretKey(identity)));
      // From here identity.key wins: a failure below is finished by the next `resumeCommit`.
      this.protectedLibrary = false;
      await this.dropProtection();
    });
  }

  /** Deletes the passkey, the key of the sync (never kept beside a key in the clear) and the wrapped key; identity.pqb last, as the others need it. */
  private async dropProtection(): Promise<void> {
    await this.dropPasskey();
    await this.dropSyncKey();
    await this.store.delete(IDENTITY_KEY);
  }

  private async dropPasskey(): Promise<void> {
    await this.store.delete(PASSKEY_INFO_KEY);
    await this.store.delete(PASSKEY_IDENTITY_KEY);
  }

  private async dropSyncKey(): Promise<void> {
    for (const name of [SYNC_KEY, NEXT_SYNC_KEY]) if (await this.store.get(name)) await this.store.delete(name);
  }

  /** The key of what localkeep keeps in this browser; null when there is none, or none that this library opens. */
  syncKey(): Promise<Uint8Array | null> {
    return this.serial(async () => this.openSyncKey(this.requireIdentity()));
  }

  /** Keeps that key, sealed to the library's; for a protected library only. */
  setSyncKey(key: Uint8Array): Promise<void> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      if (!this.protectedLibrary) throw new Error('protect the library first');
      await this.store.put(SYNC_KEY, identity.encrypt(key));
      await this.store.delete(NEXT_SYNC_KEY);
    });
  }

  /** `syncKey`, once the copy written for a new library key took the place of the other. */
  private async openSyncKey(identity: SealIdentity): Promise<Uint8Array | null> {
    if (!this.protectedLibrary) return null;
    for (const name of [NEXT_SYNC_KEY, SYNC_KEY]) {
      const sealed = await this.store.get(name);
      if (!sealed || !opens(identity, sealed)) continue;
      const key = identity.decrypt(sealed);
      if (name === NEXT_SYNC_KEY) {
        await this.store.put(SYNC_KEY, sealed);
        await this.store.delete(NEXT_SYNC_KEY);
      }
      return key;
    }
    return null;
  }

  /**
   * Finishes a new library key whose identity reached the store, or drops one
   * that did not get that far (the passkey's copy is of the old key: it goes
   * with it); then finishes an interrupted `unprotect`
   * (identity.key beside identity.pqb with no commit pending). Every step can
   * be repeated.
   */
  private async resumeCommit(): Promise<void> {
    const nextIdentity = await this.store.get(NEXT_IDENTITY_KEY);
    const nextIndex = await this.store.get(NEXT_INDEX_KEY);
    if (nextIdentity && nextIndex) {
      try {
        await this.store.put(IDENTITY_KEY, nextIdentity);
        await this.store.put(INDEX_KEY, nextIndex);
        await this.store.delete(PLAIN_IDENTITY_KEY);
        await this.dropPasskey();
        await this.store.delete(NEXT_INDEX_KEY);
        await this.store.delete(NEXT_IDENTITY_KEY);
      } catch (error) {
        throw new UnfinishedCommitError(error);
      }
    } else if (nextIndex) {
      await this.store.delete(NEXT_INDEX_KEY);
    } else if (nextIdentity) {
      // Only reachable once the index was promoted: finish the cleanup.
      await this.store.delete(PLAIN_IDENTITY_KEY);
      await this.store.delete(NEXT_IDENTITY_KEY);
    }
    if ((await this.store.get(PLAIN_IDENTITY_KEY)) !== null && (await this.store.get(IDENTITY_KEY)) !== null) {
      await this.dropProtection();
    }
  }

  /** `entry` with its current and past blobs encrypted again from `from` to `to`, as new blobs. */
  private async reencrypt(entry: DocEntry, from: SealIdentity, to: SealIdentity): Promise<DocEntry> {
    const moved = async <T extends { blob: string; sha256: string }>(ref: T, label: string): Promise<T> => {
      const ct = to.encrypt(await this.readBlob(from, label, ref));
      const blob = docKey(entry.id);
      await this.store.put(blob, ct);
      return { ...ref, blob, sha256: this.seal.sha256_hex(ct) };
    };
    const current = await moved({ blob: entry.blob, sha256: entry.sha256 }, `"${entry.name}"`);
    const versions: VersionEntry[] = [];
    for (const [i, v] of entry.versions.entries()) versions.push(await moved(v, `version ${i + 1} of "${entry.name}"`));
    return { ...copyEntry(entry), blob: current.blob, sha256: current.sha256, versions };
  }

  /** Creates a library protected by `passphrase`, and opens it; resolves to its recovery key. */
  create(passphrase: string): Promise<string> {
    return this.serial(async () => {
      if (await this.exists()) throw new Error('a vault already exists');
      if (passphrase.length === 0) throw new Error('empty passphrase');
      await this.clearRemains();
      const identity = this.seal.Identity.generate();
      try {
        await this.store.put(IDENTITY_KEY, identity.wrap(passphrase));
        this.replaceIdentity(identity);
        this.protectedLibrary = true;
        this.entries = [];
        await this.saveIndex();
        return secretKey(identity);
      } catch (error) {
        this.lock();
        throw error;
      }
    });
  }

  unlock(passphrase: string): Promise<void> {
    return this.unlockFrom(IDENTITY_KEY, (wrapped) => this.seal.Identity.unlock(wrapped, passphrase));
  }

  /** Unlocks with the 32-byte PRF output of the vault's passkey. */
  unlockWithPrf(prf: Uint8Array): Promise<void> {
    checkPrf(prf);
    return this.unlockFrom(PASSKEY_IDENTITY_KEY, (wrapped) => this.seal.Identity.unlock_with_prf(wrapped, prf));
  }

  /** The registered passkey, or null; also null when its file is damaged: the passphrase opens the library without it. */
  async passkey(): Promise<PasskeyInfo | null> {
    const raw = await this.store.get(PASSKEY_INFO_KEY);
    try {
      return raw && parsePasskeyInfo(new TextDecoder().decode(raw));
    } catch (error) {
      console.warn('the passkey cannot be used:', error);
      return null;
    }
  }

  /** Lets the passkey whose PRF output for `info.salt` is `prf` unlock the vault. */
  addPasskey(prf: Uint8Array, info: PasskeyInfo): Promise<void> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      if (!this.protectedLibrary) throw new Error('protect the library before adding a passkey');
      checkPrf(prf);
      const wrapped = identity.wrap_with_prf(prf);
      await this.store.put(PASSKEY_IDENTITY_KEY, wrapped);
      await this.store.put(PASSKEY_INFO_KEY, new TextEncoder().encode(JSON.stringify(info)));
    });
  }

  removePasskey(): Promise<void> {
    return this.serial(async () => {
      this.requireIdentity();
      await this.dropPasskey();
    });
  }

  private unlockFrom(key: string, open: (wrapped: Uint8Array) => SealIdentity): Promise<void> {
    return this.serial(async () => {
      await this.resumeCommit();
      const wrapped = await this.store.get(key);
      if (!wrapped) throw new Error(key === IDENTITY_KEY ? 'no vault here' : 'no passkey for this vault');
      const identity = open(wrapped);
      await this.openWith(identity, true);
    });
  }

  /** Loads the index with `identity` and makes it the open library's key. */
  private async openWith(identity: SealIdentity, isProtected: boolean): Promise<void> {
    let entries: DocEntry[];
    try {
      entries = await this.loadIndex(identity);
    } catch (error) {
      identity.free();
      throw error;
    }
    this.replaceIdentity(identity);
    this.protectedLibrary = isProtected;
    this.entries = entries;
    if (this.migrated) await this.saveIndex();
    await this.sweepOrphans(entries);
  }

  /**
   * Replaces the passphrase and, with it, the library key (see `rekey`): the
   * old passphrase, recovery key and passkey open nothing written from now on.
   * Resolves to the new key's recovery form. The passkey is removed.
   */
  changePassphrase(oldPassphrase: string, newPassphrase: string): Promise<string> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      if (!this.protectedLibrary) throw new Error('the library is not protected');
      if (newPassphrase.length === 0) throw new Error('empty passphrase');
      const wrapped = await this.store.get(IDENTITY_KEY);
      if (!wrapped) throw new Error('no vault here');
      this.seal.Identity.unlock(wrapped, oldPassphrase).free();
      return this.rekey(identity, newPassphrase);
    });
  }

  /** The vault key in its text form (see `recoveryKeyFile`), after checking `passphrase`. */
  recoveryKey(passphrase: string): Promise<string> {
    return this.serial(async () => {
      const wrapped = await this.store.get(IDENTITY_KEY);
      if (!wrapped) throw new Error('no vault here');
      const identity = this.seal.Identity.unlock(wrapped, passphrase);
      try {
        return secretKey(identity);
      } finally {
        identity.free();
      }
    });
  }

  /**
   * The recovery form of the open library's key, when the page closed after
   * the key was drawn and before `keyShown`; null otherwise.
   */
  unseenKey(): Promise<{ key: string; change: KeyChange } | null> {
    return this.serial(async () => {
      const raw = await this.store.get(NEW_KEY_NOTICE);
      const identity = this.requireIdentity();
      if (!raw) return null;
      const notice = parseNotice(new TextDecoder().decode(raw));
      if (notice?.key === this.keyId(identity)) return { key: secretKey(identity), change: notice.change };
      await this.dropBlob(NEW_KEY_NOTICE); // of a change that was not committed
      return null;
    });
  }

  /** The user has the recovery key: `unseenKey` stops giving it. Not once locked: the page may be closing under the dialog. */
  keyShown(): Promise<void> {
    return this.serial(async () => {
      if (this.identity) await this.dropBlob(NEW_KEY_NOTICE);
    });
  }

  /** What names `identity` in the clear: a hash of its public key. */
  private keyId(identity: SealIdentity): string {
    return this.seal.sha256_hex(new TextEncoder().encode(identity.recipient()));
  }

  /** The key an unprotected library keeps in the clear, in its text form: `protect` replaces it for good. */
  clearKey(): Promise<string> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      if (this.protectedLibrary) throw new Error('the library is protected');
      return secretKey(identity);
    });
  }

  /**
   * Opens the vault with its recovery key (or the text of the key file) and
   * protects the key with `newPassphrase`. The key must decrypt the index. It
   * stays the library key: the recovery key just used keeps working.
   */
  resetWithRecoveryKey(key: string, newPassphrase: string): Promise<void> {
    return this.serial(async () => {
      if (newPassphrase.length === 0) throw new Error('empty passphrase');
      await this.resumeCommit();
      if (!(await this.exists())) throw new Error('no vault here');
      const secret = parseRecoveryKey(key);
      if (!secret) throw new Error(`this is not a recovery key (it starts with ${RECOVERY_KEY_PREFIX})`);
      const identity = this.seal.Identity.from_secret_key(secret);
      let entries: DocEntry[];
      try {
        if (!(await this.store.get(INDEX_KEY))) throw new Error('the vault index is missing');
        entries = await this.loadIndex(identity).catch((error: unknown) => {
          throw new Error(`this recovery key does not open this vault (${error instanceof Error ? error.message : String(error)})`);
        });
        await this.store.put(IDENTITY_KEY, identity.wrap(newPassphrase));
      } catch (error) {
        identity.free();
        throw error;
      }
      this.replaceIdentity(identity);
      this.protectedLibrary = true;
      this.entries = entries;
      if (this.migrated) await this.saveIndex();
      await this.sweepOrphans(entries);
    });
  }

  /**
   * Locks `id` with its own key, wrapped by `passphrase`; the current bytes
   * and every version are encrypted again for it. There is no recovery: a
   * forgotten document passphrase loses the document. The key stays in memory.
   */
  lockDoc(id: string, passphrase: string): Promise<DocEntry> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      if (passphrase.length === 0) throw new Error('empty passphrase');
      const entry = this.findEntry(id);
      if (entry.lock) throw new Error('this document is already locked');
      const key = this.seal.Identity.generate();
      let updated: DocEntry;
      try {
        updated = { ...(await this.reencrypt(entry, identity, key)), lock: { wrapped: base64(key.wrap(passphrase)) } };
        await this.replaceEntry(updated);
      } catch (error) {
        key.free();
        throw error;
      }
      this.docKeys.get(id)?.free();
      this.docKeys.set(id, key);
      for (const old of [entry.blob, ...entry.versions.map((v) => v.blob)]) await this.dropBlob(old);
      return copyEntry(updated);
    });
  }

  /** Keeps the key of locked document `id` in memory; rejects on a wrong passphrase. */
  openDoc(id: string, passphrase: string): Promise<void> {
    return this.serial(async () => {
      this.requireIdentity();
      const entry = this.findEntry(id);
      if (!entry.lock || this.docKeys.has(id)) return;
      this.docKeys.set(id, this.seal.Identity.unlock(fromBase64(entry.lock.wrapped), passphrase));
    });
  }

  /** Whether `id` can be read now: it has no lock, or its key is in memory. */
  isDocOpen(id: string): boolean {
    const entry = this.entries.find((e) => e.id === id);
    return entry !== undefined && (!entry.lock || this.docKeys.has(id));
  }

  /** Takes the lock off `id` after checking `passphrase`; its blobs go back to the library key. */
  removeDocLock(id: string, passphrase: string): Promise<DocEntry> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      const entry = this.findEntry(id);
      if (!entry.lock) throw new Error('this document is not locked');
      const key = this.seal.Identity.unlock(fromBase64(entry.lock.wrapped), passphrase);
      let updated: DocEntry;
      try {
        updated = await this.reencrypt(entry, key, identity);
        delete updated.lock;
        await this.replaceEntry(updated);
      } finally {
        key.free();
      }
      this.docKeys.get(id)?.free();
      this.docKeys.delete(id);
      for (const old of [entry.blob, ...entry.versions.map((v) => v.blob)]) await this.dropBlob(old);
      return copyEntry(updated);
    });
  }

  /** Frees the key of locked document `id`, if it is in memory. */
  forgetDocKey(id: string): void {
    this.docKeys.get(id)?.free();
    this.docKeys.delete(id);
  }

  /** Frees the keys of every opened locked document. */
  forgetDocKeys(): void {
    for (const key of this.docKeys.values()) key.free();
    this.docKeys.clear();
  }

  /** Document `id` as a backup holds it, a locked one as its ciphertext; null when there is none. */
  whole(id: string): Promise<BackupDoc | null> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      const entry = this.entries.find((e) => e.id === id);
      return entry ? this.wholeOf(identity, entry) : null;
    });
  }

  private async wholeOf(identity: SealIdentity, entry: DocEntry): Promise<BackupDoc> {
    const label = `"${entry.name}"`;
    return asWhole(entry, entry.lock ? await this.readSealed(label, entry) : await this.readBlob(identity, label, entry));
  }

  /**
   * Makes document `id` what `doc` says, dates included, or deletes it for a null `doc`; only while it still is `expected`
   * (null: there is none). The bytes replaced become a version. When the lock is not the same, the earlier versions go:
   * they are encrypted to a key that no longer opens the document, or that must not open it any more.
   * `last` runs right before the index is written, and stops it all when it throws: nothing stays of it. Resolves to what the library then
   * holds, null once deleted; to undefined when nothing was written.
   */
  replaceWhole(id: string, doc: BackupDoc | null, expected: BackupDoc | null, last: () => void): Promise<BackupDoc | null | undefined> {
    return this.serial(async () => {
      const identity = this.requireIdentity();
      const existing = this.entries.find((e) => e.id === id);
      const here = existing ? await this.wholeOf(identity, existing) : null;
      if (!sameWhole(here, expected)) return undefined;
      const previous = this.entries;
      const others = previous.filter((e) => e.id !== id);
      let entry: DocEntry | null = null;
      if (doc) {
        const sameKey = existing !== undefined && existing.lock?.wrapped === doc.lock?.wrapped;
        const folder = doc.folder === undefined ? undefined : checkFolder(doc.folder) || undefined;
        // A locked document comes without it, and nothing in the app takes it away.
        const officePassword = doc.officePassword ?? existing?.officePassword;
        entry = {
          id,
          name: checkName(doc.name),
          size: doc.lock?.size ?? doc.bytes.length,
          created: doc.created,
          modified: doc.modified,
          sha256: '',
          blob: '',
          ...(folder === undefined ? {} : { folder }),
          ...(officePassword === undefined ? {} : { officePassword }),
          versions: [],
          ...(doc.lock ? { lock: { wrapped: doc.lock.wrapped } } : {}),
        };
        if (existing && here && sameKey && sameBytes(here.bytes, doc.bytes)) {
          Object.assign(entry, { blob: existing.blob, sha256: existing.sha256, versions: existing.versions });
        } else {
          const ct = doc.lock ? doc.bytes : identity.encrypt(doc.bytes);
          Object.assign(entry, { blob: docKey(id), sha256: this.seal.sha256_hex(ct) });
          if (existing && sameKey) entry.versions = thinned([asVersion(existing), ...existing.versions]);
          await this.store.put(entry.blob, ct);
          if (this.identity !== identity) throw new VaultLockedError();
        }
      }
      this.entries = entry ? [...others, entry] : others;
      if (entry) this.lockedGone.delete(id);
      else if (existing?.lock) this.lockedGone.set(id, { ...existing, blob: '', versions: [] });
      let allowed = false;
      try {
        await this.saveIndex(() => {
          last();
          allowed = true;
        });
      } catch (error) {
        // `lock` is not queued: what it emptied stays empty.
        if (this.identity === identity) this.entries = previous;
        if (!allowed && entry && entry.blob !== existing?.blob) await this.dropBlob(entry.blob);
        throw error;
      }
      // Of one that is gone, it stays until Home: see `lockedGone`.
      if (entry && existing?.lock?.wrapped !== entry.lock?.wrapped) this.forgetDocKey(id);
      const kept = new Set(entry ? [entry.blob, ...entry.versions.map((v) => v.blob)] : []);
      for (const ref of existing ? [existing, ...existing.versions] : []) if (!kept.has(ref.blob)) await this.dropBlob(ref.blob);
      return entry && doc ? asWhole(entry, doc.bytes) : null;
    });
  }

  /** Adds a locked document from a backup: `ciphertext` stays as is, encrypted to the key `wrapped` holds. */
  importLocked(name: string, ciphertext: Uint8Array, wrapped: string, size: number, meta: DocMeta = {}): Promise<DocEntry> {
    return this.serial(async () => {
      this.requireIdentity();
      if (!this.seal.is_sealed_box(ciphertext)) throw new Error(`"${name}" is not sealoffice ciphertext`);
      const folder = meta.folder === undefined ? undefined : checkFolder(meta.folder) || undefined;
      const now = Date.now();
      const entry: DocEntry = {
        id: meta.id ?? newId(),
        name: checkName(name),
        size,
        created: meta.created ?? now,
        modified: meta.modified ?? now,
        sha256: this.seal.sha256_hex(ciphertext),
        blob: '',
        ...(folder === undefined ? {} : { folder }),
        ...(meta.officePassword === undefined ? {} : { officePassword: meta.officePassword }),
        versions: [],
        lock: { wrapped },
      };
      entry.blob = docKey(entry.id);
      await this.store.put(entry.blob, ciphertext);
      await this.replaceEntry(entry);
      return copyEntry(entry);
    });
  }

  /** The vault's public key (base64), for files only this vault (or its recovery key) can open. */
  recipient(): string {
    return this.requireIdentity().recipient();
  }

  /** The recipient a linked disk file of `id` is encrypted to: its own key when locked, else the library's. */
  recipientFor(id: string): string {
    return this.linkKey(id).recipient();
  }

  /** Decrypts the linked disk file of `id`, encrypted to `recipientFor(id)`. */
  decryptFor(id: string, ct: Uint8Array): Uint8Array {
    return this.linkKey(id).decrypt(ct);
  }

  /** The key of `id`'s disk file; the library's for an id the index does not know. */
  private linkKey(id: string): SealIdentity {
    const entry = this.entries.find((e) => e.id === id);
    return entry ? this.keyFor(entry) : this.requireIdentity();
  }

  /** Opens a file sealed to the vault key (a linked disk file). */
  decryptForVault(ct: Uint8Array): Uint8Array {
    return this.requireIdentity().decrypt(ct);
  }

  /** Documents, most recently modified first. */
  list(): DocEntry[] {
    this.requireIdentity();
    return this.entries.map(copyEntry).sort((a, b) => b.modified - a.modified);
  }

  /** `list` once what is being written is: until then it may say what a failed write takes back. */
  settledList(): Promise<DocEntry[]> {
    return this.serial(async () => this.list());
  }

  entry(id: string): DocEntry | undefined {
    const found = this.entries.find((e) => e.id === id);
    return found && copyEntry(found);
  }

  read(id: string): Promise<Uint8Array> {
    return this.serial(async () => {
      const entry = this.findEntry(id);
      return this.readBlob(this.keyFor(entry), `"${entry.name}"`, entry);
    });
  }

  /**
   * The earlier versions of `id`, newest first. `readVersion` and
   * `restoreVersion` take an index into this list, or a version's `blob`,
   * which stays valid while newer writes shift the indexes.
   */
  versions(id: string): VersionEntry[] {
    this.requireIdentity();
    return this.findEntry(id).versions.map((v) => ({ ...v }));
  }

  /** The bytes of version `ref` (index or blob) of `id`, after the same integrity check as `read`. */
  readVersion(id: string, ref: number | string): Promise<Uint8Array> {
    return this.serial(async () => {
      const entry = this.findEntry(id);
      const i = findVersion(entry, ref);
      return this.readBlob(this.keyFor(entry), `version ${i + 1} of "${entry.name}"`, entry.versions[i]!);
    });
  }

  /** Makes version `ref` (index or blob) of `id` the current one; the replaced current becomes a version. */
  restoreVersion(id: string, ref: number | string): Promise<DocEntry> {
    return this.serial(async () => {
      const entry = this.findEntry(id);
      const identity = this.keyFor(entry);
      const i = findVersion(entry, ref);
      const bytes = this.readBlob(identity, `version ${i + 1} of "${entry.name}"`, entry.versions[i]!);
      return this.writeNow(identity, entry.name, await bytes, entry);
    });
  }

  /**
   * Stores `bytes` as a new document, or replaces document `id` (keeping the
   * replaced bytes as a version). `meta` fields override the stored ones. A
   * null `name` is the one that document `id` has by then. With `asked`, only
   * while that document still is the one the user agreed to replace.
   */
  write(name: string | null, bytes: Uint8Array, id?: string, meta: DocMeta = {}, asked?: DocEntry): Promise<DocEntry> {
    return this.serial(async () => {
      const library = this.requireIdentity();
      const stored = this.entries.find((e) => e.id === id);
      if (asked) checkAsked(stored, asked);
      const existing = id === undefined ? undefined : stored ?? this.lockedGone.get(id) ?? this.findEntry(id);
      const entry = await this.writeNow(existing ? this.keyFor(existing) : library, name ?? existing?.name ?? '', bytes, existing, meta);
      this.lockedGone.delete(entry.id);
      return entry;
    });
  }

  /** Whether `id` was locked when a sync deleted it: `write` brings it back under this id, with its lock. */
  isLockedGone(id: string): boolean {
    return this.lockedGone.has(id);
  }

  rename(id: string, name: string): Promise<DocEntry> {
    return this.serial(async () => {
      this.requireIdentity();
      return this.updateEntry(id, { name: checkName(name) });
    });
  }

  /** Moves `id` into `folder`; null or an empty name moves it to the top level. */
  setFolder(id: string, folder: string | null): Promise<DocEntry> {
    return this.serial(async () => {
      this.requireIdentity();
      const clean = folder === null ? '' : checkFolder(folder);
      return this.updateEntry(id, { folder: clean === '' ? undefined : clean });
    });
  }

  /** Folder names in use, sorted. */
  folders(): string[] {
    this.requireIdentity();
    const names = new Set(this.entries.flatMap((e) => (e.folder === undefined ? [] : [e.folder])));
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  /** Deletes document `id`; only while it still is as `asked`, when given. */
  remove(id: string, asked?: DocEntry): Promise<void> {
    return this.serial(async () => {
      this.requireIdentity();
      const entry = this.findEntry(id);
      if (asked) checkAsked(entry, asked);
      const previous = this.entries;
      this.entries = previous.filter((e) => e.id !== id);
      try {
        await this.saveIndex();
      } catch (error) {
        this.entries = previous;
        throw error;
      }
      this.docKeys.get(id)?.free();
      this.docKeys.delete(id);
      this.onChange?.();
      for (const key of [entry.blob, ...entry.versions.map((v) => v.blob)]) await this.dropBlob(key);
    });
  }

  /**
   * Deletes the key, the index and every document. The key goes first: cut
   * short, a wipe leaves a library that is gone (`clearRemains` does the rest),
   * never one that opens with documents missing.
   */
  wipe(): Promise<void> {
    return this.serial(async () => {
      this.lock();
      for (const key of [IDENTITY_KEY, PLAIN_IDENTITY_KEY, NEXT_IDENTITY_KEY, ...(await this.store.list())]) {
        await this.store.delete(key);
      }
    });
  }

  /**
   * Finishes a wipe that was cut short, before a new library is made. With no
   * key in the store nothing left there can be opened, but an old index refuses
   * the new library's (`saveIndex`), and an old passkey would open nothing.
   */
  private async clearRemains(): Promise<void> {
    const old = (await this.store.list()).filter((key) => key === INDEX_KEY || isSweepable(key));
    for (const key of [...old, PASSKEY_INFO_KEY, PASSKEY_IDENTITY_KEY, NEW_KEY_NOTICE, SYNC_KEY, NEXT_SYNC_KEY]) await this.store.delete(key);
  }

  /** Waits for pending vault work, then frees the key. */
  close(): Promise<void> {
    return this.serial(async () => {
      this.lock();
    });
  }

  lock(): void {
    this.forgetDocKeys();
    this.identity?.free();
    this.identity = null;
    this.entries = [];
  }

  /** A name not yet used in the vault, made from `name` ("a.docx" → "a (2).docx"). */
  uniqueName(name: string, exceptId?: string): string {
    const taken = new Set(this.entries.filter((e) => e.id !== exceptId).map((e) => e.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let n = 2; ; n++) {
      const candidate = `${stem} (${n})${ext}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  private async readBlob(identity: SealIdentity, label: string, ref: { blob: string; sha256: string }): Promise<Uint8Array> {
    return identity.decrypt(await this.readSealed(label, ref));
  }

  /** The ciphertext `ref` names, as it was written. */
  private async readSealed(label: string, ref: { blob: string; sha256: string }): Promise<Uint8Array> {
    const blob = await this.store.get(ref.blob);
    if (!blob) throw new DamagedDocError(`${label} is missing from storage`);
    if (this.seal.sha256_hex(blob) !== ref.sha256) {
      throw new DamagedDocError(`${label} failed its integrity check`);
    }
    return blob;
  }

  private async writeNow(
    identity: SealIdentity,
    name: string,
    bytes: Uint8Array,
    existing: DocEntry | undefined,
    meta: DocMeta = {},
  ): Promise<DocEntry> {
    const cleanName = checkName(name);
    const folder = meta.folder === undefined ? existing?.folder : checkFolder(meta.folder) || undefined;
    const officePassword = meta.officePassword ?? existing?.officePassword;
    const ct = identity.encrypt(bytes);
    const now = Date.now();
    const kept = existing?.blob
      ? [asVersion(existing), ...existing.versions]
      : [];
    const entry: DocEntry = {
      id: existing?.id ?? meta.id ?? newId(),
      name: cleanName,
      size: bytes.length,
      created: existing?.created ?? meta.created ?? now,
      modified: meta.modified ?? now,
      sha256: this.seal.sha256_hex(ct),
      blob: '',
      ...(folder === undefined ? {} : { folder }),
      ...(officePassword === undefined ? {} : { officePassword }),
      versions: thinned(kept),
      ...(existing?.lock ? { lock: { ...existing.lock } } : {}),
    };
    entry.blob = docKey(entry.id);
    // Copy-on-write: the old blob stays valid until the index no longer names it.
    await this.store.put(entry.blob, ct);
    const previous = this.entries;
    this.entries = [...previous.filter((e) => e.id !== entry.id), entry];
    try {
      await this.saveIndex();
    } catch (error) {
      this.entries = previous;
      throw error;
    }
    this.onChange?.();
    for (const dropped of kept.filter((v) => !entry.versions.includes(v))) await this.dropBlob(dropped.blob);
    return copyEntry(entry);
  }

  /** Puts `entry` in the index in place of the one with its id, and saves the index. */
  private async replaceEntry(entry: DocEntry): Promise<void> {
    const previous = this.entries;
    this.entries = [...previous.filter((e) => e.id !== entry.id), entry];
    try {
      await this.saveIndex();
    } catch (error) {
      this.entries = previous;
      throw error;
    }
    this.onChange?.();
  }

  /** The key `entry`'s blobs are encrypted to: its own when locked, else the library's. */
  private keyFor(entry: DocEntry): SealIdentity {
    const library = this.requireIdentity();
    if (!entry.lock) return library;
    const key = this.docKeys.get(entry.id);
    if (!key) throw new DocLockedError();
    return key;
  }

  /** Replaces fields of `id` other than its bytes, and saves the index. */
  private async updateEntry(id: string, changes: Partial<Omit<DocEntry, 'id' | 'blob' | 'sha256' | 'versions'>>): Promise<DocEntry> {
    const updated: DocEntry = { ...this.findEntry(id), ...changes };
    if (updated.folder === undefined) delete updated.folder;
    const previous = this.entries;
    this.entries = previous.map((e) => (e.id === id ? updated : e));
    try {
      await this.saveIndex();
    } catch (error) {
      this.entries = previous;
      throw error;
    }
    this.onChange?.();
    return copyEntry(updated);
  }

  /** Deletes a file no longer needed; a failure leaves it to the next unlock. */
  private async dropBlob(key: string): Promise<void> {
    try {
      await this.store.delete(key);
    } catch (error) {
      console.warn(`could not delete ${key}; it will be removed at next unlock:`, error);
    }
  }

  /**
   * Removes document blobs that `entries`, the whole index, does not name (left
   * by interrupted writes). Given by the caller: `lock` empties `this.entries`.
   * Never fails: what it cleans up after is already done.
   */
  private async sweepOrphans(entries: DocEntry[]): Promise<void> {
    const live = new Set(entries.flatMap((e) => [e.blob, ...e.versions.map((v) => v.blob)]));
    try {
      for (const key of await this.store.list()) {
        if (isSweepable(key) && !live.has(key)) await this.dropBlob(key);
      }
    } catch (error) {
      console.warn('could not look for leftover documents; the next unlock does it:', error);
    }
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private replaceIdentity(identity: SealIdentity): void {
    if (this.identity !== identity) this.identity?.free();
    this.identity = identity;
  }

  private requireIdentity(): SealIdentity {
    if (!this.identity) throw new VaultLockedError();
    return this.identity;
  }

  private findEntry(id: string): DocEntry {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) throw new Error('no such document');
    return entry;
  }

  private async loadIndex(identity: SealIdentity): Promise<DocEntry[]> {
    this.migrated = false;
    const blob = await this.store.get(INDEX_KEY);
    if (!blob) {
      // Documents without an index: opening would sweep them all as orphans.
      if ((await this.store.list()).some(isSweepable)) throw new Error('the vault index is missing');
      return [];
    }
    const json = new TextDecoder().decode(identity.decrypt(blob));
    const { version, docs } = parseIndex(json);
    this.migrated = version < INDEX_VERSION;
    return docs;
  }

  /** `last` runs right before the index is written, and stops that when it throws. */
  private async saveIndex(last?: () => void): Promise<void> {
    const identity = this.requireIdentity();
    const json = JSON.stringify({ version: INDEX_VERSION, docs: this.entries });
    // Before any await: `lock` empties the entries and frees the key.
    const sealed = identity.encrypt(new TextEncoder().encode(json));
    const stored = await this.store.get(INDEX_KEY);
    const committing = (await this.store.get(NEXT_IDENTITY_KEY)) !== null;
    if (this.identity !== identity) throw new VaultLockedError();
    if (committing || (stored && !opens(identity, stored))) throw new LibraryReplacedError();
    last?.();
    await this.store.put(INDEX_KEY, sealed);
  }
}

/**
 * At most MAX_VERSIONS of `versions` (newest first). Automatic saves come every
 * 30 seconds (3 in a live session): dropping the oldest each time left a few
 * minutes of history, and lost the document as it was before the work began.
 * So the newest and the oldest stay, and of the others the one whose neighbours
 * are closest for its age goes: what is left is close together for the last
 * minutes and further and further apart before, over hours, then days.
 */
export function thinned<T extends { modified: number }>(versions: T[]): T[] {
  const kept = [...versions];
  while (kept.length > MAX_VERSIONS) {
    const at = (i: number): number => kept[i]?.modified ?? 0;
    let drop = kept.length - 1;
    if (at(0) - at(drop) > ONE_EDIT_MS) {
      let closest = Infinity;
      for (let i = kept.length - 2; i > 0; i--) {
        const gap = (at(i - 1) - at(i + 1)) / Math.max(1, at(0) - at(i + 1));
        if (gap < closest) {
          closest = gap;
          drop = i;
        }
      }
    }
    kept.splice(drop, 1);
  }
  return kept;
}

/**
 * Whether the orphan sweep may delete `key`: only `docs/<name>.pqb`, a blob
 * this format writes. Any other file under docs/ (one of another format above
 * all) is never touched.
 */
export function isSweepable(key: string): boolean {
  return key.startsWith(DOCS_PREFIX) && key.endsWith(DOC_SUFFIX) && !key.slice(DOCS_PREFIX.length).includes('/');
}

/** The stored bytes of `entry`, as a version of it. */
function asVersion({ blob, sha256, size, modified }: DocEntry): VersionEntry {
  return { blob, sha256, size, modified };
}

/** `entry` as a backup holds it, with its `bytes`: the ciphertext of a locked one. */
function asWhole(entry: DocEntry, bytes: Uint8Array): BackupDoc {
  return {
    name: entry.name,
    ...(entry.folder === undefined ? {} : { folder: entry.folder }),
    // Whoever opens the backup, or the storage, could open the Office file that the locked document came from.
    ...(entry.officePassword === undefined || entry.lock ? {} : { officePassword: entry.officePassword }),
    created: entry.created,
    modified: entry.modified,
    bytes,
    ...(entry.lock ? { lock: { wrapped: entry.lock.wrapped, size: entry.size } } : {}),
  };
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export function sameLock(a: BackupDoc['lock'], b: BackupDoc['lock']): boolean {
  return a?.wrapped === b?.wrapped && a?.size === b?.size;
}

export function sameWhole(a: BackupDoc | null, b: BackupDoc | null): boolean {
  if (!a || !b) return a === b;
  return a.name === b.name && a.folder === b.folder && a.officePassword === b.officePassword && a.created === b.created &&
    a.modified === b.modified && sameLock(a.lock, b.lock) && sameBytes(a.bytes, b.bytes);
}

/** Whether `a` and `b` are the same document with the same contents, name and folder. */
export function sameEntry(a: DocEntry, b: DocEntry): boolean {
  return a.id === b.id && a.blob === b.blob && a.name === b.name && a.folder === b.folder;
}

function checkAsked(stored: DocEntry | undefined, asked: DocEntry): void {
  if (!stored || !sameEntry(stored, asked)) throw new ChangedDocError(`"${asked.name}" changed`);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function opens(identity: SealIdentity, sealed: Uint8Array): boolean {
  try {
    identity.decrypt(sealed);
    return true;
  } catch {
    return false;
  }
}

function isStorageFull(error: unknown): boolean {
  return error instanceof Error && error.name === 'QuotaExceededError';
}

/** Throws unless `prf` is a 32-byte WebAuthn PRF output. */
function checkPrf(prf: Uint8Array): void {
  if (prf.length !== 32) throw new Error('the passkey returned an unexpected PRF output');
}

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function parsePasskeyInfo(json: string): PasskeyInfo {
  const data: unknown = JSON.parse(json);
  if (typeof data !== 'object' || data === null) throw new Error('passkey.json is damaged');
  const r = data as Record<string, unknown>;
  if (typeof r.credentialId !== 'string' || typeof r.salt !== 'string') throw new Error('passkey.json is damaged');
  return { credentialId: r.credentialId, salt: r.salt };
}

function parseNotice(json: string): { key: string; change: KeyChange } | null {
  try {
    const { key, change } = JSON.parse(json) as Record<string, unknown>;
    return typeof key === 'string' ? { key, change: change === 'protected' ? 'protected' : 'changed' } : null;
  } catch (error) {
    console.warn(`${NEW_KEY_NOTICE} is damaged:`, error);
    return null;
  }
}

/**
 * How a secret key's text form starts: standard base64 of the pqbox header
 * `PQB` ‖ version 2 ‖ KEM secret key ‖ suite pqbox-max.
 */
export const RECOVERY_KEY_PREFIX = 'UFFCAgIC';

/** The secret key line in `text` (a bare key or the recovery key file), or null. */
export function parseRecoveryKey(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (isSecretKeyText(trimmed)) return trimmed;
  }
  return null;
}

/** Whether `text` looks like the text form of a secret key (seal-crypto checks it fully). */
export function isSecretKeyText(text: string): boolean {
  return text.startsWith(RECOVERY_KEY_PREFIX) && /^[A-Za-z0-9+/]+={0,2}$/.test(text);
}

/**
 * The recovery key file: the key alone, so that `pqbox open --key
 * sealoffice-recovery-key.txt` reads it.
 */
export function recoveryKeyFile(key: string): string {
  return `${key}\n`;
}

/** Reads an index of any known version; version 1 entries get no folder and no versions. */
function parseIndex(json: string): { version: number; docs: DocEntry[] } {
  const data: unknown = JSON.parse(json);
  if (typeof data !== 'object' || data === null || !('docs' in data) || !Array.isArray(data.docs)) {
    throw new Error('the vault index is damaged');
  }
  const version = 'version' in data && typeof data.version === 'number' ? data.version : 1;
  if (version > INDEX_VERSION) throw new Error('this vault was written by a newer sealoffice; update the page');
  const docs = data.docs.map((raw: unknown): DocEntry => {
    if (typeof raw !== 'object' || raw === null) throw new Error('the vault index is damaged');
    const r = raw as Record<string, unknown>;
    const id = r.id;
    if (
      typeof id !== 'string' || !isDocId(id) ||
      typeof r.name !== 'string' ||
      typeof r.size !== 'number' ||
      typeof r.created !== 'number' ||
      typeof r.modified !== 'number' ||
      typeof r.sha256 !== 'string' ||
      !isDocBlob(r.blob, id) ||
      (r.folder !== undefined && typeof r.folder !== 'string') ||
      (r.officePassword !== undefined && typeof r.officePassword !== 'string') ||
      (r.lock !== undefined && !isLock(r.lock))
    ) {
      throw new Error('the vault index is damaged');
    }
    const rawVersions = version >= 2 ? r.versions : [];
    if (!Array.isArray(rawVersions)) throw new Error('the vault index is damaged');
    const versions = rawVersions.map((v: unknown): VersionEntry => {
      if (typeof v !== 'object' || v === null) throw new Error('the vault index is damaged');
      const rv = v as Record<string, unknown>;
      if (!isDocBlob(rv.blob, id) || typeof rv.sha256 !== 'string' || typeof rv.size !== 'number' || typeof rv.modified !== 'number') {
        throw new Error('the vault index is damaged');
      }
      return { blob: rv.blob, sha256: rv.sha256, size: rv.size, modified: rv.modified };
    });
    return {
      id,
      name: r.name,
      size: r.size,
      created: r.created,
      modified: r.modified,
      sha256: r.sha256,
      blob: r.blob,
      ...(typeof r.folder === 'string' ? { folder: r.folder } : {}),
      ...(typeof r.officePassword === 'string' ? { officePassword: r.officePassword } : {}),
      versions,
      ...(isLock(r.lock) ? { lock: { wrapped: r.lock.wrapped } } : {}),
    };
  });
  return { version, docs };
}

export function isDocId(id: string): boolean {
  return /^[0-9a-f-]{36}$/.test(id);
}

function isLock(lock: unknown): lock is { wrapped: string } {
  return typeof lock === 'object' && lock !== null && typeof (lock as Record<string, unknown>).wrapped === 'string';
}

/** The text form of `identity`'s secret key. */
function secretKey(identity: SealIdentity): string {
  return identity.secret_key();
}

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function isDocBlob(blob: unknown, id: string): blob is string {
  return typeof blob === 'string' && blob.startsWith(`${DOCS_PREFIX}${id}.`) && blob.endsWith('.pqb');
}

function copyEntry(entry: DocEntry): DocEntry {
  return { ...entry, versions: entry.versions.map((v) => ({ ...v })), ...(entry.lock ? { lock: { ...entry.lock } } : {}) };
}

/** The index of version `ref` (an index or a blob key) of `entry`; throws when it is gone. */
function findVersion(entry: DocEntry, ref: number | string): number {
  const i = typeof ref === 'number' ? ref : entry.versions.findIndex((v) => v.blob === ref);
  if (!entry.versions[i]) throw new Error('no such version');
  return i;
}

/** A folder name: trimmed, one level, empty for the top level. */
function checkFolder(folder: string): string {
  const trimmed = folder.trim();
  if (/[/\\\0]/.test(trimmed)) throw new Error('folder names cannot contain / or \\');
  return trimmed;
}

function checkName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new Error('empty file name');
  if (/[/\\\0]/.test(trimmed)) throw new Error('file names cannot contain / or \\');
  return trimmed;
}

function randomHex(): string {
  const raw = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
}

function newId(): string {
  return crypto.randomUUID();
}

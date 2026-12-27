// SPDX-License-Identifier: AGPL-3.0-only
// The documents on a storage of the user's own (GitHub, GitLab, Codeberg, S3,
// WebDAV, a folder), with localkeep, which encrypts them end to end under a key
// of its own (the setup code). Each device keeps its own library, passphrase
// and recovery key: none of them goes there, nor the earlier versions, the
// links to files on disk and the settings. A locked document goes as the
// ciphertext it is, with its key wrapped by the document passphrase.
// What localkeep stores in this browser is sealed under a key that the library
// keeps (`Vault.syncKey`), so all this exists only while a protected library is open.
import { type Adapter, createKeep, type Keep, KeepError } from 'localkeep';
import type { BackupDoc } from './backup';
import { heldLibrary, type SyncPage } from './sync-switch';
import { DamagedDocError, isDocId, sameBytes, sameLock, sameWhole, type Vault, VaultLockedError } from './vault';

export { mountPanel } from 'localkeep/panel';

const DOCS = 'docs/';
const idOf = (key: string): string => key.slice(DOCS.length);

/** The documents here whose stored bytes are gone or altered, by key: the storage keeps what it has of them. */
const damaged = new Map<string, string>();
/** What came and this version cannot store. For one sync: the next one may bring what it can. */
const refused = new Set<string>();

/** The names of the documents left out because they are damaged. */
export const leftOut = (): string[] => [...damaged.values()];
export const isLeftOut = (id: string): boolean => damaged.has(DOCS + id);

function library(): { vault: Vault; page: SyncPage } {
  const held = heldLibrary();
  // Locked: `list` would be empty, which would mean that the user deleted everything.
  if (!held?.vault.unlocked) throw new KeepError('stopped', 'the library is locked');
  return held;
}

/** A lock can come at any moment: it stops the sync, and is no failure of it. */
async function unlessLocked<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw error instanceof VaultLockedError ? new KeepError('stopped', error.message) : error;
  }
}

const isDate = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isText = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string';
/** A name the library takes as it is. */
const isName = (value: unknown): value is string => typeof value === 'string' && value !== '' && value === value.trim() && !/[/\\\0]/.test(value);

/** The document a storage gave under `key`, or null for what the index could not hold: one bad entry and it no longer opens. */
export function readDoc(key: string, value: unknown): BackupDoc | null {
  if (!key.startsWith(DOCS) || !isDocId(idOf(key)) || typeof value !== 'object' || value === null) return null;
  const { name, folder, officePassword, created, modified, bytes, lock } = value as Record<string, unknown>;
  if (!isName(name) || !(folder === undefined || isName(folder)) || !isText(officePassword)) return null;
  if (!isDate(created) || !isDate(modified) || !(bytes instanceof Uint8Array)) return null;
  let locked: BackupDoc['lock'];
  if (lock !== undefined) {
    const { wrapped, size } = (lock ?? {}) as Record<string, unknown>;
    if (typeof wrapped !== 'string' || !isDate(size)) return null;
    locked = { wrapped, size };
  }
  return {
    name,
    ...(folder === undefined ? {} : { folder }),
    ...(officePassword === undefined ? {} : { officePassword }),
    created,
    modified,
    bytes,
    ...(locked ? { lock: locked } : {}),
  };
}

/** What changes as one: a lock encrypts the bytes, and each save dates them. */
const PARTS: { of(doc: BackupDoc): Partial<BackupDoc>; same(a: BackupDoc, b: BackupDoc): boolean }[] = [
  {
    of: ({ bytes, modified, lock }) => ({ bytes, modified, ...(lock ? { lock } : {}) }),
    same: (a, b) => a.modified === b.modified && sameLock(a.lock, b.lock) && sameBytes(a.bytes, b.bytes),
  },
  { of: ({ name }) => ({ name }), same: (a, b) => a.name === b.name },
  { of: ({ folder }) => (folder === undefined ? {} : { folder }), same: (a, b) => a.folder === b.folder },
  {
    of: ({ officePassword }) => (officePassword === undefined ? {} : { officePassword }),
    same: (a, b) => a.officePassword === b.officePassword,
  },
  { of: ({ created }) => ({ created }), same: (a, b) => a.created === b.created },
];

/**
 * A document changed on two devices since `base`: what each one changed. Undefined when both changed the same thing, or
 * when `base` is not known: one is then kept (`rank`), and the other is set aside, for the panel to put back.
 */
export function mergeDocs(base: BackupDoc | undefined, mine: BackupDoc, theirs: BackupDoc): BackupDoc | undefined {
  if (!base) return undefined;
  const merged: Partial<BackupDoc> = {};
  for (const { of, same } of PARTS) {
    if (same(mine, theirs) || same(theirs, base)) Object.assign(merged, of(mine));
    else if (same(mine, base)) Object.assign(merged, of(theirs));
    else return undefined;
  }
  // As the library gives a locked one.
  if (merged.lock) delete merged.officePassword;
  return merged as BackupDoc;
}

/** Half of the last date there can be. */
const HALF = 4e15;

/**
 * Which of two versions is kept, as a date: the one last edited, but always a locked one over one that is not. A change
 * made on a device that did not have the lock yet must not take it off.
 */
const rank = ({ modified, lock }: BackupDoc): number => Math.min(modified, HALF - 1) + (lock ? HALF : 0);

/** Typed while a sync was replacing it: nothing is written, and the next try saves it first. */
class Edited extends Error {}

export const adapter: Adapter = {
  app: 'sealoffice',
  schema: 1,
  // `replaceWhole` compares and writes in one turn of the library, and the index alone says what is in it
  atomic: true,
  // One document at a time: they can be large, and the index is written for each
  place: (key) => key,
  // One that was refused is not there, and was not deleted
  owns: (key) => (refused.has(key) ? undefined : key.startsWith(DOCS)),
  skip: (key) => damaged.has(key) || refused.has(key),
  label: (_key, value) => (value as BackupDoc).name,
  date: (_key, value) => rank(value as BackupDoc),
  merge: (_key, base, mine, theirs) => mergeDocs(base as BackupDoc | undefined, mine as BackupDoc, theirs as BackupDoc),

  read: (place) =>
    unlessLocked(async () => {
      const { vault, page } = library();
      if (place === undefined) {
        // What is on screen is what the user has: compared without it, it would be sent as it was, or replaced.
        if (!(await page.settle())) throw new KeepError('data', 'the document on screen could not be saved');
      }
      const records = new Map<string, BackupDoc>();
      const listed = place === undefined ? await vault.settledList() : [{ id: idOf(place), name: '' }];
      for (const { id, name } of listed) {
        const key = DOCS + id;
        try {
          const doc = await vault.whole(id);
          damaged.delete(key);
          if (doc) records.set(key, doc);
        } catch (error) {
          if (!(error instanceof DamagedDocError)) throw error;
          damaged.set(key, vault.entry(id)?.name ?? name);
        }
      }
      if (place === undefined) for (const key of damaged.keys()) if (!listed.some(({ id }) => id === idOf(key))) damaged.delete(key);
      return records;
    }),

  // Called with one key: that is what `place` says
  apply: ({ put, remove, expected, signal, wrote }) =>
    unlessLocked(async () => {
      const { vault, page } = library();
      const key = [...put.keys(), ...remove][0];
      if (key === undefined) return true;
      const id = idOf(key);
      const before = (expected.get(key) as BackupDoc | undefined) ?? null;
      const doc = put.has(key) ? readDoc(key, put.get(key)) : null;
      if (put.has(key) && !doc) {
        refused.add(key);
        return true;
      }
      const contents = !before || !doc || !sameLock(before.lock, doc.lock) || !sameBytes(before.bytes, doc.bytes);
      let after: BackupDoc | null | undefined;
      try {
        after = await vault.replaceWhole(id, doc, before, () => {
          // Disconnected, or about to be erased, while this waited for its turn
          if (signal?.aborted) throw new KeepError('stopped');
          if (contents && page.unsaved() === id) throw new Edited();
        });
      } catch (error) {
        if (error instanceof Edited) return false;
        throw error;
      }
      if (after === undefined) return false;
      await page.replaced(id, before?.name ?? doc?.name ?? '', doc ? (contents ? 'contents' : 'details') : 'deleted')
        .catch((error: unknown) => console.error('a document was replaced, but not on screen:', error));
      if (sameWhole(after, doc)) return true;
      wrote?.();
      return false;
    }),
};

/** Erases what localkeep keeps here, without its key: it need not be read. */
async function forgetAll(): Promise<void> {
  const made = createKeep({ adapter });
  await made.forget();
  await made.close();
}

/** The key of what localkeep stores here. When it is lost, so is what it sealed: forgotten, then set up again. */
async function syncKey(vault: Vault): Promise<Uint8Array> {
  const known = await vault.syncKey();
  if (known) return known;
  await forgetAll();
  const made = crypto.getRandomValues(new Uint8Array(32));
  await vault.setSyncKey(made);
  return made;
}

async function makeKeep(): Promise<Keep> {
  const { vault } = library();
  const raw = await syncKey(vault);
  // The one key that is not pqbox's to hold: localkeep takes it as the browser's own, which gives it to nobody
  const atRest = await crypto.subtle.importKey('raw', new Uint8Array(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
  raw.fill(0);
  library();
  const keep = createKeep({
    adapter,
    atRest,
    courier: new URL('./localkeep.html', location.href),
    onApplied: () => heldLibrary()?.page.synced(),
  });
  keep.subscribe(({ syncing }) => {
    if (!syncing) refused.clear();
  });
  return keep;
}

let current: Promise<Keep> | undefined;

/** One per page, while a protected library is open; rejects otherwise. */
export function getKeep(): Promise<Keep> {
  if (current) return current;
  const making = makeKeep().catch((error: unknown) => {
    if (current === making) current = undefined;
    throw error;
  });
  current = making;
  return making;
}

export async function closeKeep(): Promise<void> {
  const closing = current;
  current = undefined;
  await (await closing?.catch(() => undefined))?.close();
}

/** What `sync-switch.ts` needs of it, whether the library is open or not. */
export const keep = {
  // Made when it was not: another page may have set sync up since
  changed(): void {
    getKeep().then((made) => made.changed()).catch((error: unknown) => console.warn('the change will be sent later:', error));
  },
  async forget(): Promise<void> {
    // First: it stops what runs, here and in every tab, where closing waits for a setup to end
    await forgetAll();
    await closeKeep();
  },
};

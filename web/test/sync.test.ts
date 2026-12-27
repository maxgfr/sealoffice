// SPDX-License-Identifier: AGPL-3.0-only
// The library as localkeep reads and writes it (sync.ts): real vaults and real
// encryption, with the page around them played by the test. The whole way,
// storage included, is in e2e/sync.ts.
import { beforeEach, describe, expect, jest, setDefaultTimeout, spyOn, test } from 'bun:test';
import type { BackupDoc } from '../src/backup';
import { SaveTracker } from '../src/savetracker';
import { MemoryStore } from '../src/store';
import { adapter, leftOut, mergeDocs, readDoc } from '../src/sync';
import { changed, changedSoon, holdLibrary, sync, type SyncPage } from '../src/sync-switch';
import { Vault } from '../src/vault';
import { crypto as seal } from './seal';
import before from './fixtures/library-before-sync.json';

// As in vault.test.ts: Argon2id is slow on a busy machine.
setDefaultTimeout(120_000);

const PASSPHRASE = 'correct horse battery';
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (b: Uint8Array | undefined): string => new TextDecoder().decode(b);

/** What the page does for the sync: a test changes one thing of it. */
let page: SyncPage & { settled: boolean; editing: string | null; seen: string[] };

async function device(): Promise<{ store: MemoryStore; vault: Vault }> {
  const store = new MemoryStore();
  const vault = new Vault(store, seal);
  await vault.create(PASSPHRASE);
  return { store, vault };
}

type Docs = Map<string, BackupDoc>;
const read = async (vault: Vault, place?: string): Promise<Docs> => {
  holdLibrary(vault, page);
  return (await adapter.read(place)) as Docs;
};

/** Gives `doc` to `vault` under `key` as a sync does, from what it last read; true when it is as given, or what was said. */
async function give(vault: Vault, key: string, doc: unknown, from: Docs, signal?: AbortSignal): Promise<{ done: unknown; wrote: boolean }> {
  holdLibrary(vault, page);
  let wrote = false;
  const done = await adapter.apply({
    put: doc === null ? new Map() : new Map([[key, doc]]),
    remove: doc === null ? [key] : [],
    expected: new Map([...from].filter(([k]) => k === key)),
    signal,
    wrote: () => {
      wrote = true;
    },
  });
  return { done, wrote };
}

beforeEach(() => {
  page = {
    settled: true,
    editing: null,
    seen: [],
    settle: async () => page.settled,
    unsaved: () => page.editing,
    replaced: async (_id, name, change) => {
      page.seen.push(`${name}: ${change}`);
    },
    synced: () => undefined,
  };
});

test('a library of the version before opens as it was, and nothing in it is written', async () => {
  const store = new MemoryStore();
  for (const [key, data] of Object.entries(before.files)) await store.put(key, Uint8Array.from(Buffer.from(data, 'base64')));
  const stored = [...store.blobs].map(([k, b]) => [k, Buffer.from(b).toString('base64')]);
  const vault = new Vault(store, seal);
  expect(await vault.state()).toBe('protected');
  await vault.unlock(before.passphrase);
  expect(vault.list().map((d) => [d.name, d.folder, d.officePassword, d.versions.length, d.lock !== undefined]).sort()).toEqual([
    ['Budget.docx', undefined, 'office', 0, false],
    ['Contract.docx', 'Work', undefined, 1, false],
    ['Diary.docx', undefined, undefined, 0, true],
  ]);
  const docs = await read(vault);
  expect(docs.size).toBe(3);
  expect([...store.blobs].map(([k, b]) => [k, Buffer.from(b).toString('base64')])).toEqual(stored);
});

describe('from one device to another', () => {
  test('a document arrives whole, and is given back the same', async () => {
    const [a, b] = [await device(), await device()];
    const { id } = await a.vault.write('Plan.docx', bytes('one'), undefined, { folder: 'Work', officePassword: 'pw', created: 1000, modified: 2000 });
    const docs = await read(a.vault);
    const key = `docs/${id}`;
    expect(await give(b.vault, key, docs.get(key), new Map())).toEqual({ done: true, wrote: false });
    expect(await read(b.vault)).toEqual(docs);
    expect(b.vault.entry(id)).toMatchObject({ id, name: 'Plan.docx', folder: 'Work', officePassword: 'pw', created: 1000, modified: 2000, size: 3, versions: [] });
    // Written by the app's own means: it opens again, from the store alone
    const again = new Vault(b.store, seal);
    await again.unlock(PASSPHRASE);
    expect(text(await again.read(id))).toBe('one');
  });

  test('what it replaces stays in the history, and a new name alone adds nothing to it', async () => {
    const { vault, store } = await device();
    const { id } = await vault.write('Plan.docx', bytes('here'));
    const key = `docs/${id}`;
    let docs = await read(vault);
    await give(vault, key, { ...docs.get(key)!, bytes: bytes('there'), modified: 5000 }, docs);
    expect([text(await vault.read(id)), text(await vault.readVersion(id, 0))]).toEqual(['there', 'here']);
    docs = await read(vault);
    await give(vault, key, { ...docs.get(key)!, name: 'New.docx', folder: 'Work' }, docs);
    expect(vault.entry(id)).toMatchObject({ name: 'New.docx', folder: 'Work', modified: 5000 });
    expect(vault.versions(id)).toHaveLength(1);
    expect(page.seen).toEqual(['Plan.docx: contents', 'Plan.docx: details']);
    expect([...store.blobs.keys()].filter((k) => k.startsWith('docs/'))).toHaveLength(2);
  });

  test('a deletion takes the document and its history, and no other', async () => {
    const { vault, store } = await device();
    const { id } = await vault.write('Gone.docx', bytes('1'));
    await vault.write('Gone.docx', bytes('2'), id);
    await vault.write('Kept.docx', bytes('3'));
    expect(await give(vault, `docs/${id}`, null, await read(vault))).toEqual({ done: true, wrote: false });
    expect(vault.list().map((d) => d.name)).toEqual(['Kept.docx']);
    expect([...store.blobs.keys()].filter((k) => k.startsWith('docs/'))).toHaveLength(1);
    expect(page.seen).toEqual(['Gone.docx: deleted']);
  });

  test('a locked document stays locked on the other device, and opens there with its passphrase', async () => {
    const [a, b] = [await device(), await device()];
    const { id } = await a.vault.write('Diary.docx', bytes('one'), undefined, { officePassword: 'pw' });
    const key = `docs/${id}`;
    await give(b.vault, key, (await read(a.vault)).get(key), new Map());
    await b.vault.write('Diary.docx', bytes('one, again'), id, { modified: a.vault.entry(id)!.modified });

    await a.vault.lockDoc(id, 'its own phrase');
    const locked = (await read(a.vault)).get(key)!;
    expect(text(locked.bytes)).not.toContain('one');
    expect(locked).not.toHaveProperty('officePassword');
    const docs = await read(b.vault);
    expect(await give(b.vault, key, locked, docs)).toEqual({ done: true, wrote: false });
    // Encrypted for this library's own key, the history would open without the passphrase
    expect(b.vault.entry(id)).toMatchObject({ size: 3, versions: [], officePassword: 'pw' });
    expect([...b.store.blobs.keys()].filter((k) => k.startsWith('docs/'))).toHaveLength(1);
    expect(b.vault.isDocOpen(id)).toBe(false);
    await b.vault.openDoc(id, 'its own phrase');
    expect(text(await b.vault.read(id))).toBe('one');

    // Written with the lock on: the version before opens with the same key
    await a.vault.write('Diary.docx', bytes('two'), id);
    await give(b.vault, key, (await read(a.vault)).get(key), await read(b.vault));
    expect([text(await b.vault.read(id)), text(await b.vault.readVersion(id, 0))]).toEqual(['two', 'one']);

    // Unlocked there: it gives back the Office password that only this one still has
    await a.vault.removeDocLock(id, 'its own phrase');
    const open = { ...(await read(a.vault)).get(key)! };
    delete open.officePassword;
    expect(await give(b.vault, key, open, await read(b.vault))).toEqual({ done: false, wrote: true });
    expect(text(await b.vault.read(id))).toBe('two');
    expect((await read(b.vault)).get(key)?.officePassword).toBe('pw');
  });
});

describe('nothing is lost', () => {
  test('a document changed since it was read is not written over', async () => {
    const { vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const key = `docs/${id}`;
    const docs = await read(vault);
    await vault.write('Plan.docx', bytes('typed meanwhile'), id);
    expect(await give(vault, key, { ...docs.get(key)!, bytes: bytes('there') }, docs)).toEqual({ done: false, wrote: false });
    expect(await give(vault, key, null, docs)).toEqual({ done: false, wrote: false });
    expect(text(await vault.read(id))).toBe('typed meanwhile');
  });

  test('a document with changes on screen is neither replaced nor deleted, but can be renamed', async () => {
    const { vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const key = `docs/${id}`;
    const docs = await read(vault);
    page.editing = id;
    expect(await give(vault, key, { ...docs.get(key)!, bytes: bytes('there') }, docs)).toEqual({ done: false, wrote: false });
    expect(await give(vault, key, null, docs)).toEqual({ done: false, wrote: false });
    expect(text(await vault.read(id))).toBe('one');
    expect(vault.versions(id)).toEqual([]);
    expect((await give(vault, key, { ...docs.get(key)!, name: 'Other.docx' }, docs)).done).toBe(true);
    expect(vault.entry(id)?.name).toBe('Other.docx');
  });

  test('nothing is read while the document on screen cannot be saved', async () => {
    const { vault } = await device();
    page.settled = false;
    await expect(read(vault)).rejects.toMatchObject({ code: 'data' });
  });

  test('a locked library is never taken for an empty one', async () => {
    const { vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const docs = await read(vault);
    const reading = read(vault);
    vault.lock();
    await expect(reading).rejects.toMatchObject({ code: 'stopped' });
    await expect(read(vault)).rejects.toMatchObject({ code: 'stopped' });
    await expect(give(vault, `docs/${id}`, null, docs)).rejects.toMatchObject({ code: 'stopped' });
  });

  test('nothing is written once the sync was stopped', async () => {
    const { vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const docs = await read(vault);
    await expect(give(vault, `docs/${id}`, null, docs, AbortSignal.abort())).rejects.toMatchObject({ code: 'stopped' });
    expect(vault.list()).toHaveLength(1);
  });

  test('a deletion that is still being written is not one yet: it can fail', async () => {
    const { store, vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const put = store.put.bind(store);
    let fail = (): void => undefined;
    const writing = new Promise<void>((started) => {
      store.put = () => new Promise((_, reject) => {
        fail = () => reject(new Error('full'));
        started();
      });
    });
    const removing = vault.remove(id);
    await writing;
    const reading = read(vault);
    fail();
    await expect(removing).rejects.toThrow('full');
    store.put = put;
    expect([...(await reading).keys()]).toEqual([`docs/${id}`]);
  });

  test('a version refused at the last moment leaves nothing behind', async () => {
    const { store, vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const docs = await read(vault);
    const files = [...store.blobs.keys()].sort();
    page.editing = id;
    expect((await give(vault, `docs/${id}`, { ...docs.get(`docs/${id}`)!, bytes: bytes('there') }, docs)).done).toBe(false);
    expect([...store.blobs.keys()].sort()).toEqual(files);
  });

  test('a document renamed by a sync while it is saved keeps the new name', async () => {
    const { vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const tracker = new SaveTracker(vault, { askName: async (name) => name, confirmReplace: async () => false });
    const name = tracker.opened({ id, name: 'Plan.docx' });
    const docs = await read(vault);
    const renaming = give(vault, `docs/${id}`, { ...docs.get(`docs/${id}`)!, name: 'Final.docx' }, docs);
    expect(await tracker.save(name, bytes('two'), false)).toBe('Final.docx');
    expect((await renaming).done).toBe(true);
    expect(vault.list().map((d) => d.name)).toEqual(['Final.docx']);
    expect(text(await vault.read(id))).toBe('two');
  });

  test('a locked document deleted elsewhere comes back with its lock when it is still being typed in, or not at all', async () => {
    const { vault } = await device();
    const { id } = await vault.write('Diary.docx', bytes('one'), undefined, { folder: 'Work' });
    const key = `docs/${id}`;
    await vault.lockDoc(id, 'its own phrase');
    const tracker = new SaveTracker(vault, { askName: async (name) => name, confirmReplace: async () => false });
    const name = tracker.opened({ id, name: 'Diary.docx' });
    for (const saveAs of [false, true]) {
      expect((await give(vault, key, null, await read(vault))).done).toBe(true);
      expect(vault.list()).toEqual([]);
      expect(await tracker.save(name, bytes('two'), saveAs)).toBe('Diary.docx');
      expect(vault.entry(id)).toMatchObject({ name: 'Diary.docx', folder: 'Work', lock: {}, versions: [] });
      expect(text((await read(vault)).get(key)?.bytes)).not.toContain('two');
      expect(text(await vault.read(id))).toBe('two');
    }
    // Deleted while the save waits for its turn
    const docs = await read(vault);
    const deleting = give(vault, key, null, docs);
    await tracker.save(name, bytes('three'), false);
    await deleting;
    expect(vault.list().map((d) => d.lock !== undefined)).toEqual([true]);

    // Its key was forgotten, on Home: refused rather than stored in the clear
    await give(vault, key, null, await read(vault));
    vault.forgetDocKeys();
    await expect(tracker.save(name, bytes('four'), false)).rejects.toThrow('locked');
    expect(vault.list()).toEqual([]);
    // One that never had a lock still becomes a new document
    const plain = await vault.write('Plan.docx', bytes('one'));
    tracker.opened({ id: plain.id, name: 'Plan.docx' });
    await give(vault, `docs/${plain.id}`, null, await read(vault));
    await tracker.save('Plan.docx', bytes('two'), false);
    expect(vault.list().map((d) => [d.name, d.lock, d.id === plain.id])).toEqual([['Plan.docx', undefined, false]]);
  });

  test('a full disk leaves the library as it was', async () => {
    const { store, vault } = await device();
    const { id } = await vault.write('Plan.docx', bytes('one'));
    const key = `docs/${id}`;
    const docs = await read(vault);
    const put = store.put.bind(store);
    for (const full of ['docs/', 'index.pqb']) {
      store.put = (name, data) => (name.startsWith(full) ? Promise.reject(new DOMException('full', 'QuotaExceededError')) : put(name, data));
      await expect(give(vault, key, { ...docs.get(key)!, bytes: bytes('there') }, docs)).rejects.toThrow('full');
      expect(await read(vault)).toEqual(docs);
    }
  });

  test('a damaged document is left out and named, neither sent nor taken for deleted, until it is whole again', async () => {
    const { store, vault } = await device();
    const { id, blob } = await vault.write('Broken.docx', bytes('one'));
    await vault.write('Fine.docx', bytes('two'));
    const key = `docs/${id}`;
    const whole = store.blobs.get(blob)!;
    store.blobs.set(blob, whole.slice(1));
    expect([...(await read(vault)).values()].map((d) => d.name)).toEqual(['Fine.docx']);
    expect([leftOut(), adapter.skip?.(key)]).toEqual([['Broken.docx'], true]);
    store.blobs.set(blob, whole);
    expect((await read(vault)).size).toBe(2);
    expect([leftOut(), adapter.skip?.(key)]).toEqual([[], false]);
    store.blobs.delete(blob);
    await read(vault);
    await vault.remove(id);
    await read(vault);
    expect(leftOut()).toEqual([]);
  });

  test('what the index could not hold never reaches it', async () => {
    const { vault } = await device();
    const doc = { name: 'A.docx', created: 1, modified: 2, bytes: bytes('x') };
    const key = 'docs/00000000-0000-4000-8000-000000000000';
    expect(readDoc(key, doc)).toEqual(doc);
    for (const bad of [null, 'x', { ...doc, name: '' }, { ...doc, name: 'a/b' }, { ...doc, folder: 3 }, { ...doc, created: '1' },
      { ...doc, modified: Number.NaN }, { ...doc, bytes: 'x' }, { ...doc, lock: {} }, { ...doc, officePassword: 1 }]) {
      expect(readDoc(key, bad)).toBeNull();
    }
    expect([readDoc('docs/../index', doc), readDoc('other/00000000-0000-4000-8000-000000000000', doc)]).toEqual([null, null]);
    expect((await give(vault, key, { ...doc, name: 3 }, new Map())).done).toBe(true);
    expect(vault.list()).toEqual([]);
    // Not there, and not for having been deleted
    expect([adapter.owns?.(key), adapter.skip?.(key)]).toEqual([undefined, true]);
  });
});

test('a document changed on two devices keeps what each one changed, or both versions', () => {
  const base: BackupDoc = { name: 'A.docx', created: 1, modified: 10, bytes: bytes('base'), officePassword: 'pw' };
  const typed = { ...base, bytes: bytes('typed'), modified: 20 };
  const moved = { ...base, name: 'B.docx', folder: 'Work' };
  expect(mergeDocs(base, typed, moved)).toEqual({ ...typed, name: 'B.docx', folder: 'Work' });
  expect(mergeDocs(base, moved, typed)).toEqual({ ...typed, name: 'B.docx', folder: 'Work' });
  const { officePassword: _, ...locked } = { ...base, bytes: bytes('#####'), lock: { wrapped: 'w', size: 4 } };
  expect(mergeDocs(base, moved, locked)).toEqual({ ...locked, name: 'B.docx', folder: 'Work' });
  // Both edited it, or nothing tells what they started from: the last one wins, and localkeep sets the other aside
  expect(mergeDocs(base, typed, { ...base, bytes: bytes('there'), modified: 30 })).toBeUndefined();
  expect(mergeDocs(base, typed, locked)).toBeUndefined();
  expect(mergeDocs(undefined, typed, moved)).toBeUndefined();
});

test('the document on screen goes after a pause, before the library locks by itself, and in the end without one', () => {
  const g = globalThis as { window?: unknown };
  const had = g.window;
  jest.useFakeTimers();
  g.window = { setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args), clearTimeout: (id: Timer) => clearTimeout(id) };
  const sent = spyOn(sync, 'changed').mockImplementation(() => undefined);
  const minutes = (n: number): void => void jest.advanceTimersByTime(n * 60_000);
  try {
    changed(true);
    minutes(1);
    changed(true);
    minutes(4.5);
    expect(sent).toHaveBeenCalledTimes(0);
    minutes(1);
    expect(sent).toHaveBeenCalledTimes(1);
    for (let half = 0; half < 20; half++) {
      changed(true);
      minutes(0.5);
    }
    expect(sent).toHaveBeenCalledTimes(2);
    changed(true);
    changedSoon();
    minutes(20);
    expect(sent).toHaveBeenCalledTimes(3);
  } finally {
    sent.mockRestore();
    g.window = had;
    jest.useRealTimers();
  }
});

test('a document locked on one device and changed on the other stays locked', () => {
  const base: BackupDoc = { name: 'Plan.docx', created: 1, modified: 2, bytes: bytes('base') };
  // A lock does not date the document: the change made elsewhere looks newer.
  const locked = { ...base, bytes: bytes('sealed'), lock: { wrapped: 'key', size: 4 } };
  const edited = { ...base, bytes: bytes('edited'), modified: 9 };
  const at = (doc: BackupDoc): number => new Date(adapter.date?.('docs/a', doc) as number).getTime();
  expect(mergeDocs(base, locked, edited)).toBeUndefined();
  for (const other of [edited, { ...edited, modified: 1e300 }]) expect(at(locked)).toBeGreaterThan(at(other));
  // Of two that are alike in that, still the last one
  expect(at({ ...locked, modified: 3 })).toBeGreaterThan(at(locked));
  expect(at(edited)).toBeGreaterThan(at(base));
});

describe('the key of what the sync keeps in this browser', () => {
  const KEY = new Uint8Array(32).fill(7);

  test('follows the library key, and never stays beside one in the clear', async () => {
    const { store, vault } = await device();
    expect(await vault.syncKey()).toBeNull();
    await vault.setSyncKey(KEY);
    expect(Buffer.from(store.blobs.get('sync-key.pqb')!).includes(Buffer.from(KEY))).toBe(false);
    const old = await vault.recoveryKey(PASSPHRASE);

    await vault.changePassphrase(PASSPHRASE, 'another passphrase');
    expect(await vault.syncKey()).toEqual(KEY);
    expect([...store.blobs.keys()].filter((k) => k.startsWith('sync-key'))).toEqual(['sync-key.pqb']);
    const former = seal.Identity.from_secret_key(old);
    expect(() => former.decrypt(store.blobs.get('sync-key.pqb')!)).toThrow();

    await vault.unprotect('another passphrase');
    expect([...store.blobs.keys()].filter((k) => k.startsWith('sync-key'))).toEqual([]);
    expect([await vault.syncKey(), await vault.setSyncKey(KEY).catch(() => 'refused')]).toEqual([null, 'refused']);
  });

  test('survives a page closed anywhere during a change of passphrase', async () => {
    const source = await device();
    await source.vault.write('A.docx', bytes('one'));
    await source.vault.setSyncKey(KEY);
    for (let left = 0; ; left++) {
      const store = new MemoryStore();
      for (const [k, b] of source.store.blobs) store.blobs.set(k, b);
      const vault = new Vault(store, seal);
      await vault.unlock(PASSPHRASE);
      let writes = left;
      for (const name of ['put', 'delete'] as const) {
        const run = store[name].bind(store) as (...args: unknown[]) => Promise<void>;
        store[name] = (...args: unknown[]) => (writes-- > 0 ? run(...args) : Promise.reject(new Error('closed')));
      }
      const done = await vault.changePassphrase(PASSPHRASE, 'another passphrase').then(() => true, () => false);
      const all = writes >= 0;
      const after = new MemoryStore();
      for (const [k, b] of store.blobs) after.blobs.set(k, b);
      const again = new Vault(after, seal);
      await again.unlock('another passphrase').catch(() => again.unlock(PASSPHRASE));
      expect(await again.syncKey()).toEqual(KEY);
      expect(again.list()).toHaveLength(1);
      if (done && all) break;
    }
  }, 60_000);
});

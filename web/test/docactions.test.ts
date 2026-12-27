// SPDX-License-Identifier: AGPL-3.0-only
// What the home screen's and the app bar's actions leave the user with when
// the browser refuses something.
import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import type { Autosaver } from '../src/autosave';
import { type DiskHandle, DiskLinks } from '../src/diskfile';
import { DocActions } from '../src/docactions';
import { MemoryStore } from '../src/store';
import { sync } from '../src/sync-switch';
import { type DocEntry, Vault } from '../src/vault';
import { FakePage, settle } from './dom';
import { crypto } from './seal';

setDefaultTimeout(120_000);

let page: FakePage;
let restore: () => void;
beforeEach(() => {
  page = new FakePage();
  restore = page.install();
});
afterEach(() => restore());

async function library(): Promise<{ vault: Vault; actions: DocActions }> {
  const vault = new Vault(new MemoryStore(), crypto);
  await vault.createUnprotected();
  return { vault, actions: new DocActions(vault, crypto) };
}

/** Waits for a dialog that contains `text`. */
async function dialogWith(text: string): Promise<FakePage['dialog']> {
  for (let i = 0; i < 200; i++) {
    await settle();
    try {
      if (page.dialog.textContent.includes(text)) return page.dialog;
    } catch {
      // No dialog is open yet.
    }
  }
  throw new Error(`no dialog with "${text}"`);
}

test('a share link the browser does not copy is there in full, selected', async () => {
  const { vault, actions } = await library();
  const random = globalThis.crypto.getRandomValues(new Uint8Array(3000)); // does not compress: a long link
  const doc = await vault.write('a.docx', random);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('refused')) } });
  try {
    const done = actions.shareDoc(doc.id);
    (await dialogWith('Link with the key included')).button('Link with the key included').click();
    const dialog = await dialogWith('Copy link');
    dialog.button('Copy link').click();
    await settle();
    expect(dialog.textContent).toContain('Could not copy');
    const field = dialog.querySelector('textarea');
    expect(field?.selected).toMatch(/^https:\/\/sealoffice\.test\/#s=v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{4000,}\.[A-Za-z0-9_-]{43}$/);
    dialog.button('Close').click();
    await done;
  } finally {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
});

test('a large document shared with a separate passphrase: the passphrase is not in what is sent', async () => {
  const { vault, actions } = await library();
  const random = new Uint8Array(1_300_000); // does not compress: too large for a link
  for (let i = 0; i < random.length; i += 65_536) globalThis.crypto.getRandomValues(random.subarray(i, i + 65_536));
  const doc = await vault.write('a.docx', random);
  const done = actions.shareDoc(doc.id);
  (await dialogWith('Link with the key included')).button('Link + passphrase given separately…').click();
  const ask = await dialogWith('Give this passphrase');
  for (const label of ['Passphrase', 'Repeat passphrase']) ask.field(label).value = 'told.by.phone';
  ask.button('Make link').click();
  const dialog = await dialogWith('too large for a link');
  expect(page.downloads).toEqual(['a.docx.pqb']);
  expect(dialog.querySelector('textarea')?.value).toBe('https://sealoffice.test/');
  expect(dialog.textContent).toContain('Import');
  dialog.button('Close').click();
  await done;
});

test('a deleted document leaves no link to its file on disk behind', async () => {
  const { vault, actions } = await library();
  const handles = new Map<string, DiskHandle>();
  const links = new DiskLinks({
    get: async (id) => handles.get(id),
    put: async (id, handle) => void handles.set(id, handle),
    delete: async (id) => void handles.delete(id),
    keys: async () => [...handles.keys()],
  }, vault, crypto);
  actions.attachDiskLinks(links);
  const doc = await vault.write('a.docx', new Uint8Array([1]));
  await links.link(doc.id, {
    name: 'a.docx.pqb',
    getFile: async () => new Blob(),
    createWritable: async () => ({ write: async () => undefined, close: async () => undefined }),
  }, new Uint8Array([1]));
  expect(handles.size).toBe(1);
  const done = actions.deleteDoc(doc);
  const dialog = await dialogWith('Its file on disk stays');
  dialog.button('Delete').click();
  expect(await done).toBe(true);
  expect(vault.list()).toEqual([]);
  expect(handles.size).toBe(0);
});

test('a document changed by a sync while its deletion is asked for is asked for again', async () => {
  const { vault, actions } = await library();
  const doc = await vault.write('a.docx', new Uint8Array([1]));
  const done = actions.deleteDoc(doc);
  const dialog = await dialogWith('removed from the library for good');
  await vault.write('a.docx', new Uint8Array([2]), doc.id);
  dialog.button('Delete').click();
  const again = await dialogWith('changed since you');
  expect(await vault.read(doc.id)).toEqual(new Uint8Array([2]));
  again.button('Delete').click();
  expect(await done).toBe(true);
  expect(vault.list()).toEqual([]);
});

test('a document changed or moved since its menu was opened is not deleted as it was', async () => {
  const { vault, actions } = await library();
  const doc = await vault.write('a.docx', new Uint8Array([1]));
  await vault.write('a.docx', new Uint8Array([2]), doc.id);
  const done = actions.deleteDoc(doc);
  const dialog = await dialogWith('changed since');
  await vault.setFolder(doc.id, 'Work');
  dialog.button('Delete').click();
  await settle();
  await settle();
  expect(vault.list()).toHaveLength(1);
  (await dialogWith('changed since')).button('Delete').click();
  expect(await done).toBe(true);
  expect(vault.list()).toEqual([]);
});

test('the linked file of a document locked on another device follows it, for its new passphrase', async () => {
  const { vault, actions } = await library();
  const { id } = await vault.write('a.docx', new Uint8Array([1]));
  const handles = new Map<string, DiskHandle>();
  const links = new DiskLinks({
    get: async (key) => handles.get(key),
    put: async (key, handle) => void handles.set(key, handle),
    delete: async (key) => void handles.delete(key),
    keys: async () => [...handles.keys()],
  }, vault, crypto);
  actions.attachDiskLinks(links);
  let onDisk = new Uint8Array();
  await links.link(id, {
    name: 'a.docx.pqb',
    getFile: async () => new Blob(),
    createWritable: async () => ({ write: async (data) => void (onDisk = data), close: async () => undefined }),
  }, new Uint8Array([1]));
  await vault.write('a.docx', new Uint8Array([2]), id);
  await vault.lockDoc(id, 'its own phrase');
  vault.forgetDocKeys();
  await actions.followLinks([id]);
  expect(onDisk).toEqual((await vault.whole(id))!.bytes as Uint8Array<ArrayBuffer>);
  await vault.openDoc(id, 'its own phrase');
  expect(vault.decryptFor(id, onDisk)).toEqual(new Uint8Array([2]));
});

test('the deletion of a damaged document says that the storage gives it back', async () => {
  const { vault, actions } = await library();
  const [broken, fine] = [await vault.write('a.docx', new Uint8Array([1])), await vault.write('b.docx', new Uint8Array([1]))];
  const setUp = spyOn(sync, 'isSetUp').mockReturnValue(true);
  const load = spyOn(sync, 'load').mockResolvedValue({ isLeftOut: (id: string) => id === broken.id } as Awaited<ReturnType<typeof sync.load>>);
  try {
    for (const [doc, says] of [[broken, 'comes back at the next sync'], [fine, 'It goes from your other devices too']] as const) {
      const done = actions.deleteDoc(doc);
      (await dialogWith(says)).button('Cancel').click();
      expect(await done).toBe(false);
    }
  } finally {
    setUp.mockRestore();
    load.mockRestore();
  }
});

/** A file on disk the browser no longer lets the page write, as after a reload; `refusing` can change. */
function diskFile(): { handle: DiskHandle; refusing: boolean } {
  const file = {
    refusing: false,
    handle: {
      name: 'a.docx.pqb',
      getFile: async () => new Blob(),
      createWritable: async () => ({ write: async () => undefined, close: async () => undefined }),
      queryPermission: async (): Promise<PermissionState> => (file.refusing ? 'prompt' : 'granted'),
      requestPermission: async (): Promise<PermissionState> => (file.refusing ? 'denied' : 'granted'),
    },
  };
  return file;
}

async function linkedLibrary(): Promise<{ vault: Vault; actions: DocActions; file: { refusing: boolean }; id: string }> {
  const { vault, actions } = await library();
  const handles = new Map<string, DiskHandle>();
  const links = new DiskLinks({
    get: async (id) => handles.get(id),
    put: async (id, handle) => void handles.set(id, handle),
    delete: async (id) => void handles.delete(id),
    keys: async () => [...handles.keys()],
  }, vault, crypto);
  actions.attachDiskLinks(links);
  const { id } = await vault.write('a.docx', new Uint8Array([1]));
  const file = diskFile();
  await links.link(id, file.handle, new Uint8Array([1]));
  return { vault, actions, file, id };
}

const entryOf = (vault: Vault, id: string): DocEntry => {
  const entry = vault.entry(id);
  if (!entry) throw new Error('no such document');
  return entry;
};

test('a lock put on or taken off is reported as done when only the linked file could not follow', async () => {
  const { vault, actions, file, id } = await linkedLibrary();
  file.refusing = true;
  const locked = actions.lockDoc(entryOf(vault, id));
  const lock = await dialogWith('There is no recovery');
  for (const label of ['Document passphrase', 'Repeat document passphrase']) lock.field(label).value = 'a passphrase';
  lock.check('I understand that a forgotten passphrase cannot be recovered');
  lock.button('Lock').click();
  (await dialogWith('no permission to write')).button('OK').click();
  expect(await locked).toBe(true);
  expect(entryOf(vault, id).lock).toBeDefined();

  const removed = actions.removeLock(entryOf(vault, id));
  const remove = await dialogWith('Remove the lock');
  remove.field('Document passphrase').value = 'a passphrase';
  remove.button('Remove lock').click();
  (await dialogWith('no permission to write')).button('OK').click();
  expect(await removed).toBe(true);
  expect(entryOf(vault, id).lock).toBeUndefined();
});

test('a restored version is shown in the editor even when the linked file could not follow', async () => {
  const { vault, actions, file, id } = await linkedLibrary();
  await vault.write('a.docx', new Uint8Array([2]), id);
  const shown: number[][] = [];
  actions.attachEditor({
    autosaver: { flush: async () => 'clean' } as unknown as Autosaver,
    currentId: () => id,
    editing: () => id,
    unsaved: () => null,
    open: (doc) => void shown.push([...doc.bytes]),
  });
  file.refusing = true;
  const done = actions.history(entryOf(vault, id));
  (await dialogWith('Version history')).button('Restore').click();
  (await dialogWith('Restore this version?')).button('Restore').click();
  (await dialogWith('no permission to write')).button('OK').click();
  expect(await done).toBe(true);
  expect(shown).toEqual([[1]]);
});

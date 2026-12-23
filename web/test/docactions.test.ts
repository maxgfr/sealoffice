// SPDX-License-Identifier: AGPL-3.0-only
// What the home screen's and the app bar's actions leave the user with when
// the browser refuses something.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { type DiskHandle, DiskLinks } from '../src/diskfile';
import { DocActions } from '../src/docactions';
import { MemoryStore } from '../src/store';
import { Vault } from '../src/vault';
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

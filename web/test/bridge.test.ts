// SPDX-License-Identifier: AGPL-3.0-only
// The save made by a lock, down to the file on disk.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Autosaver } from '../src/autosave';
import { Bridge } from '../src/bridge';
import { handOver, lockNow, setSaveBeforeLock } from '../src/lock';
import type { DocEntry, Vault } from '../src/vault';
import { deferred, FakePage, settle } from './dom';

let page: FakePage;
let restore: () => void;
beforeEach(() => {
  page = new FakePage();
  restore = page.install();
});
afterEach(() => {
  setSaveBeforeLock(async () => 'clean');
  restore();
});

/** An open document with a change to save, linked to a file whose write ends when `disk` does. */
function openDocument(): { events: string[]; vault: Vault; disk: ReturnType<typeof deferred<void>> } {
  const events: string[] = [];
  const entry = { id: 'doc-1', name: 'a.docx' } as DocEntry;
  let open = true;
  const vault = {
    entry: () => entry,
    write: async () => {
      events.push('library');
      return entry;
    },
    close: async () => {
      open = false;
      events.push('closed');
    },
  } as unknown as Vault;
  const bridge = new Bridge(vault, async () => null, () => undefined);
  bridge.install();
  bridge.track({ id: entry.id, name: entry.name, bytes: new Uint8Array() });
  const disk = deferred<void>();
  bridge.setAfterSave(async () => {
    await disk.promise;
    events.push(open ? 'file' : 'file refused');
  });
  let dirty = true;
  const autosaver = new Autosaver({
    is_dirty: () => dirty,
    save_now: () => {
      dirty = false;
      queueMicrotask(() => void window.ibisOfficeSaveFile?.('a.docx', new Uint8Array(1), false));
      return true;
    },
  }, bridge.saved);
  setSaveBeforeLock(() => bridge.saveAll(autosaver));
  return { events, vault, disk };
}

test('a lock waits for the linked file of the save it makes', async () => {
  const { events, vault, disk } = openDocument();
  const locking = lockNow(vault, false);
  await settle();
  expect(events).toEqual(['library']);
  disk.resolve();
  await locking;
  expect(events).toEqual(['library', 'file', 'closed']);
  expect(page.reloads).toBe(1);
});

test('a linked file that never ends does not keep the library open', async () => {
  const { events, vault } = openDocument();
  const locking = lockNow(vault, false);
  await settle();
  page.fire(5_000);
  await locking;
  expect(events).toEqual(['library', 'closed']);
  expect(page.reloads).toBe(1);
});

test('storage full: another tab does not get the library, and the document can still be downloaded', async () => {
  let closed = false;
  let full = true;
  const entry = { id: 'doc-1', name: 'a.docx' } as DocEntry;
  const vault = {
    entry: () => entry,
    write: async () => {
      if (full) throw new Error('storage is full');
      return entry;
    },
    close: async () => {
      closed = true;
    },
  } as unknown as Vault;
  const bridge = new Bridge(vault, async () => null, () => undefined);
  bridge.install();
  bridge.track({ id: entry.id, name: entry.name, bytes: new Uint8Array() });
  const autosaver = new Autosaver({
    is_dirty: () => true,
    save_now: () => {
      queueMicrotask(() => void window.ibisOfficeSaveFile?.('a.docx', new Uint8Array([1, 2, 3]), false).catch(() => undefined));
      return true;
    },
  }, bridge.saved);
  setSaveBeforeLock(() => bridge.saveAll(autosaver), () => bridge.unsaved);

  expect(await handOver(vault)).toBe(false);
  await settle();
  expect(closed).toBe(false);
  expect(page.reloads).toBe(0);
  expect(page.dialog.textContent).toContain('storage is full');
  page.dialog.button('Download it, not encrypted').click();
  expect(page.downloads).toEqual(['a.docx']);
  page.dialog.button('OK').click();
  await settle();

  full = false;
  expect(await handOver(vault)).toBe(true);
  expect(bridge.unsaved).toBeNull();
  expect(closed).toBe(true);
  expect(page.reloads).toBe(1);
});

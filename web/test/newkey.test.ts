// SPDX-License-Identifier: AGPL-3.0-only
// A change of library key that the page does not live to finish: another tab
// takes the library, or the page closes before the recovery key is stored.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import type { DiskLinks } from '../src/diskfile';
import { HANDOVER_HELD_MS, handOver } from '../src/lock';
import { changePassphraseDialog, protectDialog, resumeNewKey } from '../src/settings';
import { MemoryStore } from '../src/store';
import { Vault } from '../src/vault';
import { FakePage, settle } from './dom';
import { crypto } from './seal';

setDefaultTimeout(120_000);

const PASS = 'correct horse battery';
const NEXT = 'new passphrase 2';
const KEY = /UFFCAgIC[A-Za-z0-9+/]+={0,2}/;
let page: FakePage;
let restore: () => void;
beforeEach(() => {
  page = new FakePage();
  restore = page.install();
});
afterEach(() => restore());

/** Links that count how often every file was rewritten; `stale` could not be. */
function countingLinks(stale: string[] = []): { links: DiskLinks; rewrites: () => number } {
  let rewrites = 0;
  return { links: { rewriteAll: async () => { rewrites++; return stale; } } as unknown as DiskLinks, rewrites: () => rewrites };
}

/** Waits for the dialog that shows a recovery key, and returns the key. */
async function shownKey(): Promise<string> {
  for (;;) {
    await settle();
    const key = page.dialog.querySelector('pre')?.textContent;
    if (key) return key;
    const error = page.dialog.querySelectorAll('p').find((p) => /^(wrong|the vault)/.test(p.textContent));
    if (error) throw new Error(error.textContent);
  }
}

async function store(on = page): Promise<void> {
  on.dialog.check('I have stored the recovery key');
  on.dialog.button('Continue').click();
  await settle();
}

/** A new page on the same library; the function returned ends what the old one, gone in a browser, was still doing. */
function reload(): () => Promise<void> {
  const old = page;
  restore();
  page = new FakePage();
  restore = page.install();
  return () => store(old);
}

test('another tab takes the library while the new recovery key is on screen: it shows the key and rewrites the files', async () => {
  const blobs = new MemoryStore();
  const vault = new Vault(blobs, crypto);
  await vault.create(PASS);
  void changePassphraseDialog(vault, countingLinks().links);
  await settle();
  for (const [label, value] of [['Current passphrase', PASS], ['New passphrase', NEXT], ['Repeat new passphrase', NEXT]] as const) {
    page.dialog.field(label).value = value;
  }
  page.dialog.button('Change').click();
  const key = await shownKey();
  expect(key).toMatch(KEY);

  // The other tab does not take it from under the user's eyes, nor wait for ever.
  const handing = handOver(vault);
  await settle();
  expect(vault.unlocked).toBe(true);
  page.fire(HANDOVER_HELD_MS);
  await handing;
  expect(vault.unlocked).toBe(false);
  expect(page.reloads).toBe(1);

  const endOldPage = reload();
  const there = new Vault(blobs, crypto);
  await there.unlock(NEXT);
  const { links, rewrites } = countingLinks(['b.docx']);
  const resumed = resumeNewKey(there, links);
  expect(await shownKey()).toBe(key);
  expect(page.dialog.textContent).toContain('The old one no longer opens this library');
  expect(page.dialog.textContent).toContain('Keep the old recovery key for the .pqb files');
  expect(rewrites()).toBe(0); // the browser wants a click first
  await store();
  expect(rewrites()).toBe(1);
  expect(page.dialog.textContent).toContain('could not be rewritten: b.docx');
  page.dialog.button('OK').click();
  await resumed;
  // Once is enough.
  await resumeNewKey(there, links);
  expect(rewrites()).toBe(1);
  await endOldPage();
});

test('a page closed before the first recovery key is stored shows it at the next unlock', async () => {
  const blobs = new MemoryStore();
  const vault = new Vault(blobs, crypto);
  await vault.createUnprotected();
  void protectDialog(vault, null);
  await settle();
  page.dialog.field('Passphrase').value = PASS;
  page.dialog.field('Repeat passphrase').value = PASS;
  page.dialog.button('Protect').click();
  const key = await shownKey();

  const endOldPage = reload();
  const next = new Vault(blobs, crypto);
  await next.unlock(PASS);
  const resumed = resumeNewKey(next, null);
  expect(await shownKey()).toBe(key);
  expect(page.dialog.textContent).toContain('Your library was protected with a new key');
  await store();
  await resumed;
  expect(await next.unseenKey()).toBeNull();
  await endOldPage();
});

test('a recovery key stored at once is not shown again', async () => {
  const vault = new Vault(new MemoryStore(), crypto);
  await vault.createUnprotected();
  const done = protectDialog(vault, null);
  await settle();
  page.dialog.field('Passphrase').value = PASS;
  page.dialog.field('Repeat passphrase').value = PASS;
  page.dialog.button('Protect').click();
  await shownKey();
  await store();
  expect(await done).toBe(true);
  expect(await vault.unseenKey()).toBeNull();
});

// SPDX-License-Identifier: AGPL-3.0-only
// The dialogs that change the library key: what a cancel, a forced close or a
// failure leaves the user with.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { recoveryKeyDialog, startAutoLock, wipeDialog } from '../src/lock';
import { changePassphraseDialog, protectDialog, settingsDialog } from '../src/settings';
import type { DiskLinks } from '../src/diskfile';
import type { DocActions } from '../src/docactions';
import { sync } from '../src/sync-switch';
import { form } from '../src/ui';
import type { Vault } from '../src/vault';
import { deferred, type FakeElement, FakePage, settle } from './dom';

const PASS = 'a long passphrase';
let page: FakePage;
let restore: () => void;
beforeEach(() => {
  page = new FakePage();
  restore = page.install();
});
afterEach(() => restore());

const vaultWith = (parts: Record<string, unknown>): Vault =>
  ({ isProtected: true, passkey: async () => null, keyShown: async () => undefined, close: async () => undefined, ...parts }) as unknown as Vault;

function fill(dialog: FakeElement, values: Record<string, string>): void {
  for (const [label, value] of Object.entries(values)) dialog.field(label).value = value;
}

/** Everything a user can do to get out of a dialog. */
async function tryToLeave(dialog: FakeElement): Promise<void> {
  dialog.button('Cancel').click();
  dialog.dispatch('cancel'); // Escape
  dialog.close(); // Escape again: the browser closes the dialog without asking
  await settle();
}

async function storeKey(key: string): Promise<void> {
  expect(page.dialog.textContent).toContain(key);
  page.dialog.check('I have stored the recovery key');
  page.dialog.button('Continue').click();
  await settle();
}

describe('leaving a dialog while it changes the library key', () => {
  test('a passphrase change goes on, and the new recovery key is shown', async () => {
    const change = deferred<string>();
    const done = changePassphraseDialog(vaultWith({ changePassphrase: () => change.promise }), null);
    await settle();
    const dialog = page.dialog;
    fill(dialog, { 'Current passphrase': 'old one', 'New passphrase': PASS, 'Repeat new passphrase': PASS });
    dialog.button('Change').click();
    await settle();
    await tryToLeave(dialog);
    expect(page.dialog).toBe(dialog);
    expect(dialog.button('Cancel').disabled).toBe(true);
    expect(dialog.textContent).toContain('can no longer be cancelled');
    change.resolve('NEW-KEY');
    await settle();
    await storeKey('NEW-KEY');
    expect(await done).toBe(true);
  });

  test('Escape does not reach the dialog below while the work goes on', async () => {
    const work = deferred<string | null>();
    const done = form({ title: 'Work', fields: [], submit: 'Go', validate: () => work.promise });
    await settle();
    expect(page.press('Escape')).toBe(true);
    page.dialog.button('Go').click();
    await settle();
    expect(page.press('Escape')).toBe(false);
    expect(page.press('Tab')).toBe(true);
    work.resolve(null);
    await done;
    expect(page.press('Escape')).toBe(true);
  });

  test('protecting goes on, and the recovery key is shown', async () => {
    const change = deferred<string>();
    const done = protectDialog(vaultWith({ isProtected: false, protect: () => change.promise }), null);
    await settle();
    const dialog = page.dialog;
    fill(dialog, { Passphrase: PASS, 'Repeat passphrase': PASS });
    dialog.button('Protect').click();
    await settle();
    await tryToLeave(dialog);
    change.resolve('NEW-KEY');
    await settle();
    await storeKey('NEW-KEY');
    expect(await done).toBe(true);
  });

  test('removing the protection goes on, and Settings says so', async () => {
    const change = deferred<void>();
    const vault = vaultWith({ recoveryKey: async () => 'KEY', unprotect: () => change.promise.then(() => { (vault as { isProtected: boolean }).isProtected = false; }) });
    let changed = 0;
    const actions = { diskLinks: null, run: (action: () => Promise<unknown>) => void action() } as unknown as DocActions;
    void settingsDialog(vault, actions, { changed: () => { changed++; } });
    await settle();
    page.dialog.button('Remove protection…').click();
    await settle();
    const dialog = page.dialog;
    fill(dialog, { Passphrase: PASS });
    dialog.check('I understand that the documents will no longer be protected');
    dialog.button('Remove protection').click();
    await settle();
    await tryToLeave(dialog);
    expect(page.dialog).toBe(dialog);
    change.resolve();
    await settle();
    expect(changed).toBe(1);
    expect(page.dialog.textContent).toContain('Not protected');
  });
});

test('a wrong passphrase at Remove protection leaves what the sync keeps here, connected or not', async () => {
  const forget = spyOn(sync, 'forget').mockResolvedValue(undefined);
  try {
    const wrong = async (): Promise<never> => {
      throw new Error('wrong passphrase');
    };
    const vault = vaultWith({ recoveryKey: wrong, unprotect: wrong });
    void settingsDialog(vault, { diskLinks: null, run: (action: () => Promise<unknown>) => void action() } as unknown as DocActions, { changed: () => undefined });
    await settle();
    page.dialog.button('Remove protection…').click();
    await settle();
    fill(page.dialog, { Passphrase: 'another one' });
    page.dialog.check('I understand that the documents will no longer be protected');
    page.dialog.button('Remove protection').click();
    await settle();
    expect(page.dialog.textContent).toContain('wrong passphrase');
    expect(forget).not.toHaveBeenCalled();
  } finally {
    forget.mockRestore();
  }
});

describe('the last dialog of a change of key closes once the library knows that the key was shown', () => {
  for (const stale of [[], ['b.docx']]) {
    test(stale.length === 0 ? 'the recovery key itself' : 'the list of the files that were not rewritten', async () => {
      const written = deferred<void>();
      let asked = 0;
      const vault = vaultWith({
        isProtected: false,
        protect: async () => 'NEW-KEY',
        keyShown: () => {
          asked++;
          return written.promise;
        },
      });
      const done = protectDialog(vault, { rewriteAll: async () => stale } as unknown as DiskLinks);
      await settle();
      fill(page.dialog, { Passphrase: PASS, 'Repeat passphrase': PASS });
      page.dialog.button('Protect').click();
      await settle();
      if (stale.length > 0) {
        await storeKey('NEW-KEY');
        expect(asked).toBe(0); // closed here, the page has yet to tell about the files
      }
      const last = page.dialog;
      if (stale.length > 0) last.button('OK').click();
      else await storeKey('NEW-KEY');
      await settle();
      expect(asked).toBe(1);
      expect(last.open).toBe(true);
      written.resolve();
      expect(await done).toBe(true);
      expect(last.open).toBe(false);
    });
  }
});

describe('the automatic lock during a change of key', () => {
  const IDLE_MS = 10 * 60_000;
  const HELD_MS = 2 * 60_000;

  /** A passphrase change on its way, in a tab left alone. */
  async function changing(): Promise<{ change: ReturnType<typeof deferred<string>>; done: Promise<boolean> }> {
    const change = deferred<string>();
    const vault = vaultWith({ changePassphrase: () => change.promise });
    startAutoLock(vault);
    const done = changePassphraseDialog(vault, null);
    await settle();
    fill(page.dialog, { 'Current passphrase': 'old one', 'New passphrase': PASS, 'Repeat new passphrase': PASS });
    page.dialog.button('Change').click();
    await settle();
    return { change, done };
  }

  test('waits until the user has the new recovery key', async () => {
    const { change, done } = await changing();
    page.fire(IDLE_MS);
    await settle();
    expect(page.reloads).toBe(0);
    change.resolve('NEW-KEY');
    await settle();
    expect(page.reloads).toBe(0);
    await storeKey('NEW-KEY');
    expect(await done).toBe(true);
    await settle();
    expect(page.reloads).toBe(1); // nobody touched the page: the lock was due
  });

  test('does not wait for ever', async () => {
    const { change, done } = await changing();
    change.resolve('NEW-KEY');
    page.document.visibilityState = 'hidden';
    page.emit('visibilitychange');
    page.fire(HELD_MS); // hidden for two minutes: the lock is due
    await settle();
    expect(page.reloads).toBe(0);
    page.fire(HELD_MS); // still nobody
    await settle();
    expect(page.reloads).toBe(1);
    await storeKey('NEW-KEY'); // for the tests that follow: a real page is gone
    await done;
  });

  test('is dropped when the user is back', async () => {
    const { change, done } = await changing();
    page.fire(IDLE_MS);
    change.resolve('NEW-KEY');
    await settle();
    page.emit('pointerdown');
    await storeKey('NEW-KEY');
    await done;
    await settle();
    expect(page.reloads).toBe(0);
  });

  test('is not put off by a change that was refused', async () => {
    const { change, done } = await changing();
    change.reject(new Error('wrong passphrase'));
    await settle();
    expect(page.dialog.textContent).toContain('wrong passphrase');
    page.fire(IDLE_MS);
    await settle();
    expect(page.reloads).toBe(1);
    page.dialog.button('Cancel').click();
    expect(await done).toBe(false);
  });
});

test('protecting offers the key it deletes, when files on disk can need it', async () => {
  const links = { rewriteAll: async () => [] } as unknown as DiskLinks;
  const vault = vaultWith({ isProtected: false, clearKey: async () => 'OLD-KEY' });
  void protectDialog(vault, links);
  await settle();
  expect(page.dialog.textContent).toContain('.pqb files saved on disk before this');
  page.dialog.button('Download the current library key').click();
  await settle();
  expect(page.downloads).toEqual(['sealoffice-old-library-key.txt']);
  page.dialog.button('Cancel').click();

  void protectDialog(vault, null); // this browser links no file
  await settle();
  expect(page.dialog.textContent).not.toContain('Download the current library key');
});

describe('a form', () => {
  const open = (validate: () => string | null | Promise<string | null>): Promise<unknown> =>
    form({ title: 'Form', fields: [{ name: 'a', label: 'A' }], submit: 'OK', validate });

  test('can be cancelled before it is sent, and again after a refusal', async () => {
    const before = open(() => null);
    page.dialog.dispatch('cancel');
    expect(await before).toBeNull();

    const refused = deferred<string | null>();
    const after = open(() => refused.promise);
    const input = page.dialog.field('A');
    input.focus();
    page.dialog.button('OK').click();
    refused.resolve('No.');
    await settle();
    expect(page.dialog.textContent).toContain('No.');
    expect(page.dialog.textContent).not.toContain('can no longer be cancelled');
    expect([input, page.dialog.button('OK')].map((c) => c.disabled)).toEqual([false, false]);
    expect(page.document.activeElement).toBe(input);
    page.dialog.button('Cancel').click();
    expect(await after).toBeNull();
  });

  test('that fails at once shows the error and works again', async () => {
    let fail = true;
    const done = open(() => {
      if (fail) throw new Error('damaged file');
      return null;
    });
    page.dialog.button('OK').click();
    await settle();
    expect(page.dialog.textContent).toContain('damaged file');
    fail = false;
    page.dialog.button('OK').click();
    expect(await done).toEqual({ a: '' });
  });
});

test('the recovery key stays on screen when the browser closes its dialog', async () => {
  const done = recoveryKeyDialog('NEW-KEY');
  page.dialog.dispatch('cancel');
  page.dialog.close();
  await settle();
  await storeKey('NEW-KEY');
  await done;
});

test('deleting everything forgets this site\'s settings, and leaves those of the other sites of the origin', async () => {
  const kept = new Map([['sealoffice-idle-minutes', '30'], ['sealoffice-sort', 'name'], ['sealoffice-view', 'list'], ['other-site', 'theirs']]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { removeItem: (key: string) => kept.delete(key) } });
  try {
    const done = wipeDialog(vaultWith({ wipe: async () => undefined }));
    await settle();
    fill(page.dialog, { Confirmation: 'DELETE' });
    page.dialog.button('Delete everything').click();
    await done;
    expect([...kept.keys()]).toEqual(['other-site']);
    expect(page.reloads).toBe(1);
  } finally {
    Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

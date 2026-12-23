// SPDX-License-Identifier: AGPL-3.0-only
// The library on browser storage that runs out of space, or is cut in the middle of a write.
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { OpfsStore } from '../src/store';
import { UnfinishedCommitError, Vault } from '../src/vault';
import { FakeOpfs } from './opfs';
import { crypto } from './seal';

setDefaultTimeout(120_000);

const PASS = 'correct horse battery';
const NEXT = 'new passphrase 2';
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
afterAll(() => {
  if (storage) Object.defineProperty(navigator, 'storage', storage);
  else Reflect.deleteProperty(navigator, 'storage');
});

/** A library of two documents and a version (three blobs), open. */
async function library(passphrase: string | null): Promise<{ fs: FakeOpfs; vault: Vault }> {
  const fs = new FakeOpfs();
  fs.install();
  const vault = new Vault(new OpfsStore(), crypto);
  if (passphrase === null) await vault.createUnprotected();
  else await vault.create(passphrase);
  const a = await vault.write('a.docx', bytes('a1'));
  await vault.write('a.docx', bytes('a2'), a.id);
  await vault.write('b.xlsx', bytes('b1'));
  return { fs, vault };
}

async function expectComplete(vault: Vault): Promise<void> {
  const docs = vault.list().sort((x, y) => x.name.localeCompare(y.name));
  expect(docs.map((d) => d.name)).toEqual(['a.docx', 'b.xlsx']);
  expect(text(await vault.read(docs[0]!.id))).toBe('a2');
  expect(text(await vault.readVersion(docs[0]!.id, 0))).toBe('a1');
  expect(text(await vault.read(docs[1]!.id))).toBe('b1');
}

/** Three blobs, the new key's notice, the index and the identity: the commit is decided by the sixth write. */
const COMMIT = 6;

describe('storage full while the passphrase changes', () => {
  for (let n = 0; n < COMMIT; n++) {
    test(`before the commit (after ${n} writes): refused, nothing left behind, the library as it was`, async () => {
      const { fs, vault } = await library(PASS);
      const before = fs.files();
      fs.writesLeft = n;
      await expect(vault.changePassphrase(PASS, NEXT)).rejects.toThrow(/Nothing was changed: free some space/);
      expect(fs.files()).toEqual(before);
      // Still open, and usable once there is space.
      fs.writesLeft = Infinity;
      await expectComplete(vault);
      const reopened = new Vault(new OpfsStore(), crypto);
      expect(await reopened.state()).toBe('protected');
      await reopened.unlock(PASS);
      await expectComplete(reopened);
      await reopened.changePassphrase(PASS, NEXT);
      await expectComplete(reopened);
    });
  }

  for (let n = COMMIT; n < COMMIT + 2; n++) {
    test(`at the commit (after ${n} writes): each start says what to do, and finishes once there is space`, async () => {
      const { fs, vault } = await library(PASS);
      fs.writesLeft = n;
      const advice = /storage is full.*Your documents are intact\. Free some space on this device, then reload this page/;
      const refused = vault.changePassphrase(PASS, NEXT);
      await expect(refused).rejects.toThrow(/^the new passphrase is set, but /);
      await expect(refused).rejects.toThrow(advice);
      expect(vault.unlocked).toBe(false);
      for (let start = 0; start < 2; start++) {
        fs.writesLeft = 0;
        const again = new Vault(new OpfsStore(), crypto).state();
        await expect(again).rejects.toBeInstanceOf(UnfinishedCommitError);
        await expect(again).rejects.toThrow(advice);
      }
      fs.writesLeft = Infinity;
      const reopened = new Vault(new OpfsStore(), crypto);
      expect(await reopened.state()).toBe('protected');
      await reopened.unlock(NEXT);
      await expectComplete(reopened);
    });
  }
});

describe('a write cut short leaves an empty file, never taken for a key', () => {
  test('a crash at any write of a passphrase change', async () => {
    for (let n = 0; n < COMMIT + 2; n++) {
      const { fs, vault } = await library(PASS);
      fs.onFull = 'crash';
      fs.writesLeft = n;
      await expect(vault.changePassphrase(PASS, NEXT)).rejects.toThrow();
      fs.restart();
      const reopened = new Vault(new OpfsStore(), crypto);
      expect(await reopened.state()).toBe('protected');
      await reopened.unlock(n < COMMIT ? PASS : NEXT);
      await expectComplete(reopened);
    }
  });

  test('a crash while the key is written in the clear by unprotect', async () => {
    const { fs, vault } = await library(PASS);
    fs.onFull = 'crash';
    fs.writesLeft = 0;
    await expect(vault.unprotect(PASS)).rejects.toThrow('crash');
    fs.restart();
    const reopened = new Vault(new OpfsStore(), crypto);
    expect(await reopened.state()).toBe('protected');
    await reopened.unlock(PASS);
    await expectComplete(reopened);
  });

  test('a crash while an unprotected library gets its first passphrase', async () => {
    const { fs, vault } = await library(null);
    fs.onFull = 'crash';
    fs.writesLeft = COMMIT - 1;
    await expect(vault.protect(PASS)).rejects.toThrow('crash');
    fs.restart();
    const reopened = new Vault(new OpfsStore(), crypto);
    expect(await reopened.state()).toBe('open');
    await reopened.openUnprotected();
    await expectComplete(reopened);
  });
});

test('a browser that refuses to store anything is told apart from a broken library', async () => {
  const refused = { getDirectory: () => Promise.reject(new DOMException('The operation is insecure.', 'SecurityError')) };
  Object.defineProperty(navigator, 'storage', { configurable: true, value: refused });
  await expect(new Vault(new OpfsStore(), crypto).state()).rejects.toThrow('private window');
});

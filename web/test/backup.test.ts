// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { backupFileName, createBackup, openBackup, restoreBackup, restoreIntoNewVault } from '../src/backup';
import { MemoryStore } from '../src/store';
import { readTar } from '../src/tar';
import { DocLockedError, Vault } from '../src/vault';
import { crypto } from './seal';

// bun ignores bunfig's [test] timeout, and the default is reset per file: Argon2id needs the intended 120 s.
setDefaultTimeout(120_000);

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

async function vaultWith(): Promise<Vault> {
  const vault = new Vault(new MemoryStore(), crypto);
  await vault.create('vault passphrase');
  const a = await vault.write('a.docx', bytes('old a'), undefined, { folder: 'Work', officePassword: 'office' });
  await vault.write('a.docx', bytes('current a'), a.id);
  await vault.write('Été.xlsx', bytes('b'));
  return vault;
}

describe('backup', () => {
  test('file name', () => {
    expect(backupFileName(new Date(2026, 0, 5))).toBe('sealoffice-backup-2026-01-05.tar.pqb');
  });

  test('holds the current versions and a manifest; restores into an empty vault', async () => {
    const source = await vaultWith();
    const backup = await createBackup(source, 'backup pw', crypto, new Date(2026, 9, 13));
    expect(backup.name).toBe('sealoffice-backup-2026-10-13.tar.pqb');
    expect(crypto.is_passphrase_file(backup.bytes)).toBe(true);
    // A passphrase file around a plain tar.
    // Numbered in vault order; documents written in the same millisecond may come either way.
    const names = readTar(crypto.decrypt_passphrase(backup.bytes, 'backup pw')).map((f) => f.name);
    expect(names[0]).toBe('sealoffice-backup/manifest.json');
    expect(names.slice(1).map((n) => n.replace(/files\/[12]-/, 'files/N-')).sort())
      .toEqual(['sealoffice-backup/files/N-a.docx', 'sealoffice-backup/files/N-Été.xlsx'].sort());
    expect(names.slice(1).map((n) => n.match(/files\/(\d)-/)?.[1]).sort()).toEqual(['1', '2']);
    expect(() => openBackup(backup.bytes, 'wrong', crypto)).toThrow('wrong passphrase');
    const tampered = backup.bytes.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => openBackup(tampered, 'backup pw', crypto)).toThrow('wrong passphrase');

    const docs = openBackup(backup.bytes, 'backup pw', crypto);
    const target = new Vault(new MemoryStore(), crypto);
    await target.create('another passphrase');
    await restoreBackup(target, docs);
    const restored = target.list().sort((x, y) => x.name.localeCompare(y.name));
    expect(restored.map((e) => e.name)).toEqual(['a.docx', 'Été.xlsx']);
    const a = restored[0];
    if (!a) throw new Error('not restored');
    expect(text(await target.read(a.id))).toBe('current a');
    expect(a.folder).toBe('Work');
    expect(a.officePassword).toBe('office');
    expect(a.versions).toEqual([]);
  }, 30_000);

  test('a backup made before a passphrase change still opens with its own passphrase', async () => {
    const vault = await vaultWith();
    const { bytes: backup } = await createBackup(vault, 'vault passphrase', crypto);
    await vault.changePassphrase('vault passphrase', 'another passphrase');
    expect(() => openBackup(backup, 'another passphrase', crypto)).toThrow('wrong passphrase');
    await restoreBackup(vault, openBackup(backup, 'vault passphrase', crypto));
    expect(vault.list()).toHaveLength(4);
  }, 30_000);

  test('restored documents keep their dates; an impossible one is replaced', async () => {
    const vault = new Vault(new MemoryStore(), crypto);
    await vault.createUnprotected();
    const plain = { name: 'a.docx', bytes: bytes('a'), created: 1_600_000_000_000, modified: 1_700_000_000_000 };
    const locked = new Vault(new MemoryStore(), crypto);
    await locked.createUnprotected();
    const source = await locked.write('b.docx', bytes('b'));
    await locked.lockDoc(source.id, 'doc pass');
    const whole = await locked.whole(source.id);
    if (!whole) throw new Error('not there');
    const before = Date.now();
    await restoreBackup(vault, [
      plain,
      { ...whole, created: 1_500_000_000_000, modified: 1_650_000_000_000 },
      { name: 'c.docx', bytes: bytes('c'), created: -5, modified: 1e300 },
    ]);
    const dates = (name: string): (number | undefined)[] => {
      const entry = vault.list().find((e) => e.name === name);
      return [entry?.created, entry?.modified];
    };
    expect(dates('a.docx')).toEqual([1_600_000_000_000, 1_700_000_000_000]);
    expect(dates('b.docx')).toEqual([1_500_000_000_000, 1_650_000_000_000]);
    for (const date of dates('c.docx')) expect(date).toBeGreaterThanOrEqual(before);
  }, 60_000);

  test('a document replaced while the backup is made is in it as one version, not two halves', async () => {
    const vault = new Vault(new MemoryStore(), crypto);
    await vault.createUnprotected();
    const { id } = await vault.write('Old.docx', bytes('old'), undefined, { created: 1000, modified: 1000 });
    const gone = await vault.write('Gone.docx', bytes('gone'), undefined, { modified: 500 });
    await vault.write('First.docx', bytes('first'));
    const old = await vault.whole(id);
    // The backup waits for its first document: these two take their turn right after it.
    const backing = createBackup(vault, 'pw', crypto);
    const replacing = vault.replaceWhole(id, { name: 'New.docx', created: 1000, modified: 2000, bytes: bytes('new') }, old, () => undefined);
    await Promise.all([replacing, vault.remove(gone.id)]);
    const docs = openBackup((await backing).bytes, 'pw', crypto).map((d) => [d.name, d.modified, text(d.bytes)]);
    expect(docs.slice(1)).toEqual([['New.docx', 2000, 'new']]);
  }, 30_000);

  test('the Office password of a locked document is not in a backup', async () => {
    const vault = new Vault(new MemoryStore(), crypto);
    await vault.createUnprotected();
    const doc = await vault.write('secret.docx', bytes('secret'), undefined, { officePassword: 'the office one' });
    await vault.lockDoc(doc.id, 'doc pass');
    const backup = await createBackup(vault, 'pw', crypto);
    expect(text(crypto.decrypt_passphrase(backup.bytes, 'pw'))).not.toContain('the office one');
    // A backup made before this still opens, with what it holds.
    const [made] = openBackup(backup.bytes, 'pw', crypto);
    if (!made) throw new Error('not backed up');
    const [restored] = await restoreBackup(vault, [{ ...made, officePassword: 'the office one' }]);
    expect(restored?.officePassword).toBe('the office one');
  }, 30_000);

  test('a restored library has the same documents, not others alike: two devices then sync them as one', async () => {
    const source = await vaultWith();
    const locked = source.list().find((e) => e.name === 'Été.xlsx');
    await source.lockDoc(locked?.id ?? '', 'doc pass');
    const backup = await createBackup(source, 'pw', crypto);
    const target = new Vault(new MemoryStore(), crypto);
    await restoreIntoNewVault(target, backup.bytes, 'pw', 'another', crypto);
    const ids = (vault: Vault): string[] => vault.list().map((e) => `${e.id} ${e.name}`).sort();
    expect(ids(target)).toEqual(ids(source));
    // Beside others, they are documents of their own, and an id is never given twice
    const docs = openBackup(backup.bytes, 'pw', crypto);
    await restoreBackup(target, docs);
    expect(new Set(target.list().map((e) => e.id)).size).toBe(4);
    const twice = new Vault(new MemoryStore(), crypto);
    await twice.createUnprotected();
    await restoreBackup(twice, [...docs, ...docs, { ...docs[0]!, id: '../index' }], true);
    expect(twice.list()).toHaveLength(5);
    expect(twice.list().every((e) => /^[0-9a-f-]{36}$/.test(e.id))).toBe(true);
  }, 60_000);

  test('a restore that fails halfway adds nothing, so that a second try adds each document once', async () => {
    const backup = openBackup((await createBackup(await vaultWith(), 'pw', crypto)).bytes, 'pw', crypto);
    class FullStore extends MemoryStore {
      docsLeft = Infinity;
      override async put(key: string, value: Uint8Array): Promise<void> {
        if (key.startsWith('docs/') && this.docsLeft-- <= 0) throw new Error('storage is full');
        await super.put(key, value);
      }
    }
    const store = new FullStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    await vault.write('mine.docx', bytes('mine'));
    store.docsLeft = 1;
    await expect(restoreBackup(vault, backup)).rejects.toThrow('storage is full');
    expect(vault.list().map((e) => e.name)).toEqual(['mine.docx']);
    store.docsLeft = Infinity;
    await restoreBackup(vault, backup);
    expect(vault.list().map((e) => e.name).sort()).toEqual(['a.docx', 'mine.docx', 'Été.xlsx'].sort());
  }, 60_000);

  test('merging renames clashing documents', async () => {
    const vault = await vaultWith();
    const docs = openBackup((await createBackup(vault, 'pw', crypto)).bytes, 'pw', crypto);
    await restoreBackup(vault, docs);
    expect(vault.list().map((e) => e.name).sort()).toEqual(['a (2).docx', 'a.docx', 'Été (2).xlsx', 'Été.xlsx'].sort());
  }, 30_000);

  test('one damaged document does not keep the others out of the backup', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    await vault.write('good.docx', bytes('good'));
    const gone = await vault.write('gone.docx', bytes('gone'));
    const altered = await vault.write('altered.docx', bytes('altered'));
    await vault.lockDoc(altered.id, 'doc pass');
    await store.delete(gone.blob);
    await store.put(vault.entry(altered.id)?.blob ?? '', bytes('not what was written'));
    const leftOut: string[] = [];
    const backup = await createBackup(vault, 'pw', crypto, new Date(), (name) => leftOut.push(name));
    expect(leftOut.sort()).toEqual(['altered.docx', 'gone.docx']);
    expect(openBackup(backup.bytes, 'pw', crypto).map((d) => d.name)).toEqual(['good.docx']);
    // A library locked meanwhile is no damaged document: no short backup is made of it.
    const other = await vaultWith();
    const locking = createBackup(other, 'pw', crypto, new Date(), (name) => leftOut.push(name));
    other.lock();
    await expect(locking).rejects.toThrow();
    expect(leftOut).toHaveLength(2);
  }, 60_000);

  test('restoring into a new vault leaves nothing behind on failure', async () => {
    const backup = (await createBackup(await vaultWith(), 'backup pw', crypto)).bytes;
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await expect(restoreIntoNewVault(vault, backup, 'wrong', 'new vault pass', crypto)).rejects.toThrow('wrong passphrase');
    expect(await vault.exists()).toBe(false);
    const damaged = backup.slice(0, backup.length - 40);
    await expect(restoreIntoNewVault(vault, damaged, 'backup pw', 'new vault pass', crypto)).rejects.toThrow();
    expect(await vault.exists()).toBe(false);

    // A storage failure while writing the documents wipes the new vault.
    class FailingDocs extends MemoryStore {
      override async put(key: string, value: Uint8Array): Promise<void> {
        if (key.startsWith('docs/')) throw new Error('quota exceeded');
        await super.put(key, value);
      }
    }
    const failing = new FailingDocs();
    const other = new Vault(failing, crypto);
    await expect(restoreIntoNewVault(other, backup, 'backup pw', 'new vault pass', crypto)).rejects.toThrow('quota exceeded');
    expect(await other.exists()).toBe(false);
    expect(failing.blobs.size).toBe(0);

    // Retrying with the right passphrase then works.
    await restoreIntoNewVault(vault, backup, 'backup pw', 'new vault pass', crypto);
    expect(vault.list()).toHaveLength(2);
    expect(store.blobs.size).toBeGreaterThan(0);
  }, 60_000);

  test('refuses other files', async () => {
    expect(() => openBackup(bytes('PK not pqbox'), 'pw', crypto)).toThrow('not a sealoffice backup');
    const sealed = crypto.Identity.generate();
    expect(() => openBackup(sealed.encrypt(bytes('x')), 'pw', crypto)).toThrow('not a sealoffice backup');
    sealed.free();
    const notBackup = crypto.encrypt_passphrase(bytes('x'.repeat(1024)), 'pw');
    expect(() => openBackup(notBackup, 'pw', crypto)).toThrow();
  });

  test('a locked document stays locked through a backup', async () => {
    const source = await vaultWith();
    const plain = source.list().find((e) => e.name === 'Été.xlsx');
    if (!plain) throw new Error('missing');
    await source.lockDoc(plain.id, 'doc pass');
    const backup = await createBackup(source, 'backup pw', crypto);
    const tar = readTar(crypto.decrypt_passphrase(backup.bytes, 'backup pw'));
    const file = tar.find((f) => f.name.endsWith('-Été.xlsx'));
    expect(file && crypto.is_sealed_box(file.bytes)).toBe(true);

    const target = new Vault(new MemoryStore(), crypto);
    await target.createUnprotected();
    await restoreBackup(target, openBackup(backup.bytes, 'backup pw', crypto));
    const restored = target.list().find((e) => e.name === 'Été.xlsx');
    if (!restored) throw new Error('not restored');
    expect(restored.lock).toBeDefined();
    expect(restored.size).toBe(1);
    expect(target.isDocOpen(restored.id)).toBe(false);
    await expect(target.read(restored.id)).rejects.toThrow(DocLockedError);
    await expect(target.openDoc(restored.id, 'wrong')).rejects.toThrow('wrong passphrase');
    await target.openDoc(restored.id, 'doc pass');
    expect(text(await target.read(restored.id))).toBe('b');
  }, 60_000);
});

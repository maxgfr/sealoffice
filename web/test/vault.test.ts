// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, setDefaultTimeout, setSystemTime, test } from 'bun:test';
import { MemoryStore } from '../src/store';
import { DocLockedError, isSweepable, MAX_VERSIONS, parseRecoveryKey, recoveryKeyFile, Vault, VaultLockedError } from '../src/vault';
import { crypto } from './seal';

// bun ignores bunfig's [test] timeout, and the default is reset per file: Argon2id needs the intended 120 s.
setDefaultTimeout(120_000);

const PASS = 'correct horse battery';
/** A pqbox-max sealed box: `PQB`, version 2, type 0x21, suite 0x02. */
const SEALED_BOX = [0x50, 0x51, 0x42, 0x02, 0x21, 0x02];
/** A sealoffice passphrase file, format version 2. */
const PASSPHRASE_MAGIC = new TextEncoder().encode('sealoffice/passphrase\x02');
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

class FailingIndexStore extends MemoryStore {
  failIndex = false;

  override async put(key: string, value: Uint8Array): Promise<void> {
    if (this.failIndex && key === 'index.pqb') throw new Error('index put failed');
    await super.put(key, value);
  }
}

async function fresh(): Promise<{ store: MemoryStore; vault: Vault }> {
  const store = new MemoryStore();
  const vault = new Vault(store, crypto);
  await vault.create(PASS);
  return { store, vault };
}

function isSealedBox(blob: Uint8Array): boolean {
  return SEALED_BOX.every((b, i) => blob[i] === b);
}

function isPassphraseFile(blob: Uint8Array): boolean {
  return PASSPHRASE_MAGIC.every((b, i) => blob[i] === b);
}

describe('vault', () => {
  test('create, lock, unlock, wrong passphrase', async () => {
    const { store, vault } = await fresh();
    expect(await vault.exists()).toBe(true);
    expect(vault.unlocked).toBe(true);
    await expect(vault.create(PASS)).rejects.toThrow('a vault already exists');
    vault.lock();
    expect(() => vault.list()).toThrow(VaultLockedError);
    const other = new Vault(store, crypto);
    await expect(other.unlock('wrong passphrase!')).rejects.toThrow('wrong passphrase');
    expect(other.unlocked).toBe(false);
    await other.unlock(PASS);
    expect(other.list()).toEqual([]);
  });

  test('a missing index is an error, and the documents are not swept', async () => {
    const { store, vault } = await fresh();
    await vault.write('a.docx', bytes('kept'));
    vault.lock();
    await store.delete('index.pqb');
    const docs = (await store.list()).filter((k) => k.startsWith('docs/'));
    expect(docs).toHaveLength(1);
    await expect(new Vault(store, crypto).unlock(PASS)).rejects.toThrow('index is missing');
    expect(await store.list()).toEqual(expect.arrayContaining(docs));
  });

  test('write, read, list, rename, remove', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('first'));
    const b = await vault.write('b.xlsx', bytes('second'));
    expect(text(await vault.read(a.id))).toBe('first');
    expect(vault.list().map((e) => e.name).sort()).toEqual(['a.docx', 'b.xlsx']);
    expect(vault.entry(a.id)?.size).toBe(5);

    const updated = await vault.write('a.docx', bytes('first, edited'), a.id);
    expect(updated.id).toBe(a.id);
    expect(updated.created).toBe(a.created);
    expect(text(await vault.read(a.id))).toBe('first, edited');
    expect(vault.list()).toHaveLength(2);

    const renamed = await vault.rename(b.id, 'budget.xlsx');
    expect(renamed.name).toBe('budget.xlsx');
    expect(vault.uniqueName('budget.xlsx')).toBe('budget (2).xlsx');
    expect(vault.uniqueName('budget.xlsx', b.id)).toBe('budget.xlsx');

    await vault.remove(b.id);
    expect(vault.list().map((e) => e.id)).toEqual([a.id]);
    expect(await store.get(b.blob)).toBeNull();
    await expect(vault.read(b.id)).rejects.toThrow('no such document');
  });

  test('index survives a reload', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('notes.docx', bytes('kept'));
    vault.lock();
    const reopened = new Vault(store, crypto);
    await reopened.unlock(PASS);
    expect(reopened.list()).toEqual([a]);
    expect(text(await reopened.read(a.id))).toBe('kept');
  });

  test('change passphrase', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('still here'));
    await expect(vault.changePassphrase('not the passphrase', 'new passphrase 2')).rejects.toThrow('wrong passphrase');
    await vault.changePassphrase(PASS, 'new passphrase 2');
    vault.lock();
    const reopened = new Vault(store, crypto);
    await expect(reopened.unlock(PASS)).rejects.toThrow('wrong passphrase');
    await reopened.unlock('new passphrase 2');
    expect(text(await reopened.read(a.id))).toBe('still here');
  });

  test('changing the passphrase draws a new library key: the old one opens nothing written since', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('v1'));
    await vault.write('a.docx', bytes('v2'), a.id);
    const locked = await vault.write('b.docx', bytes('own key'));
    await vault.lockDoc(locked.id, 'document passphrase');
    const oldRecovery = await vault.recoveryKey(PASS);
    // A copy of the library taken before (a disk backup, another profile).
    const copy = new MemoryStore();
    for (const [key, blob] of store.blobs) copy.blobs.set(key, blob.slice());

    const recovery = await vault.changePassphrase(PASS, 'new passphrase 2');
    expect(parseRecoveryKey(recovery)).toBe(recovery);
    expect(recovery).not.toBe(oldRecovery);
    expect(await vault.recoveryKey('new passphrase 2')).toBe(recovery);
    await vault.write('later.docx', bytes('later'));
    expect([...store.blobs.keys()].filter((k) => k.endsWith('.next'))).toEqual([]);
    const old = crypto.Identity.from_secret_key(oldRecovery);
    for (const [key, blob] of store.blobs) {
      if (key.startsWith('docs/') || key === 'index.pqb') expect(() => old.decrypt(blob)).toThrow();
    }
    old.free();
    expect(text(await vault.readVersion(a.id, 0))).toBe('v1');
    await vault.openDoc(locked.id, 'document passphrase');
    expect(text(await vault.read(locked.id))).toBe('own key');
    vault.lock();
    await expect(vault.resetWithRecoveryKey(oldRecovery, 'x'.repeat(12))).rejects.toThrow('does not open this vault');

    const before = new Vault(copy, crypto);
    await before.unlock(PASS);
    expect(text(await before.read(a.id))).toBe('v2');
    before.lock();
    await before.resetWithRecoveryKey(oldRecovery, 'another passphrase');
    expect(text(await before.read(a.id))).toBe('v2');
  });

  test('a crash at any step of a passphrase change, or of finishing it, leaves one whole library', async () => {
    const NEXT = 'new passphrase 2';
    class CrashingStore extends MemoryStore {
      ops = 0;
      crashAt = Infinity;

      private step(): void {
        if (++this.ops >= this.crashAt) throw new Error('crash');
      }

      override async put(key: string, value: Uint8Array): Promise<void> {
        this.step();
        await super.put(key, value);
      }

      override async delete(key: string): Promise<void> {
        this.step();
        await super.delete(key);
      }
    }
    const store = new CrashingStore();
    const vault = new Vault(store, crypto);
    await vault.create(PASS);
    const a = await vault.write('a.docx', bytes('a1'));
    await vault.write('a.docx', bytes('a2'), a.id);
    const b = await vault.write('b.xlsx', bytes('b1'));
    const locked = await vault.write('c.docx', bytes('c1'));
    await vault.lockDoc(locked.id, 'document passphrase');
    const prf = new Uint8Array(32).fill(7);
    await vault.addPasskey(prf, { credentialId: 'id', salt: 'salt' });
    vault.lock();
    const copy = (from: Map<string, Uint8Array>, crashAt = Infinity): CrashingStore => {
      const s = new CrashingStore();
      for (const [key, blob] of from) s.blobs.set(key, blob.slice());
      s.crashAt = crashAt;
      return s;
    };
    /** The library as built above, unlocked, about to crash at operation `crashAt`. */
    const build = async (crashAt: number): Promise<{ store: CrashingStore; vault: Vault }> => {
      const s = copy(store.blobs);
      const v = new Vault(s, crypto);
      await v.unlock(PASS);
      s.ops = 0;
      s.crashAt = crashAt;
      return { store: s, vault: v };
    };
    const probe = await build(Infinity);
    await probe.vault.changePassphrase(PASS, NEXT);
    const total = probe.store.ops;
    // 3 blobs, the notice, index and identity (next), then promoting them and cleaning up, then 3 old blobs swept.
    expect(total).toBeGreaterThanOrEqual(12);

    const check = async (s: CrashingStore, where: string): Promise<'old' | 'new'> => {
      const reopened = new Vault(s, crypto);
      expect(await reopened.state()).toBe('protected');
      const opens = async (passphrase: string): Promise<boolean> => reopened.unlock(passphrase).then(() => true, () => false);
      const isNew = await opens(NEXT);
      if (!isNew) expect(`${where}: ${await opens(PASS)}`).toBe(`${where}: true`);
      expect(text(await reopened.read(a.id))).toBe('a2');
      expect(text(await reopened.readVersion(a.id, 0))).toBe('a1');
      expect(text(await reopened.read(b.id))).toBe('b1');
      await reopened.openDoc(locked.id, 'document passphrase');
      expect(text(await reopened.read(locked.id))).toBe('c1');
      expect([...s.blobs.keys()].filter((k) => k.endsWith('.next'))).toEqual([]);
      // Two blobs of a, one of b, one of c: nothing left over.
      expect([...s.blobs.keys()].filter((k) => k.startsWith('docs/'))).toHaveLength(4);
      // The passkey opens the old library, or is gone with it: never a copy of a key that opens nothing.
      if (isNew) expect(await reopened.passkey()).toBeNull();
      else {
        reopened.lock();
        await reopened.unlockWithPrf(prf);
      }
      return isNew ? 'new' : 'old';
    };

    const contents = (s: CrashingStore): string[] => [...s.blobs].map(([key, blob]) => `${key} ${crypto.sha256_hex(blob)}`).sort();

    const outcomes: string[] = [];
    for (let n = 1; n <= total; n++) {
      const { store: s, vault: v } = await build(n);
      await v.changePassphrase(PASS, NEXT).catch(() => undefined); // a failed sweep is not an error
      const crashed = s.blobs;
      const resumed = copy(crashed);
      await new Vault(resumed, crypto).state();
      // The next start can crash too, at any of its steps: the one after ends the same.
      for (let m = 1, done = false; !done; m++) {
        const again = copy(crashed, m);
        done = await new Vault(again, crypto).state().then(() => true, () => false);
        again.crashAt = Infinity;
        await new Vault(again, crypto).state();
        expect(contents(again)).toEqual(contents(resumed));
      }
      outcomes.push(await check(resumed, `step ${n}`));
    }
    // One switch, never back.
    const at = outcomes.indexOf('new');
    expect(at).toBe(6);
    expect(outcomes.slice(at).every((o) => o === 'new')).toBe(true);
  });

  test('a tab left behind by a passphrase change in another one saves nothing, and the library still opens', async () => {
    const { store, vault: stale } = await fresh();
    const doc = await stale.write('a.docx', bytes('a1'));
    const other = new Vault(store, crypto);
    await other.unlock(PASS);
    await other.changePassphrase(PASS, 'new passphrase 2');
    await expect(stale.write('a.docx', bytes('a2'), doc.id)).rejects.toThrow('changed in another tab');
    await expect(stale.rename(doc.id, 'b.docx')).rejects.toThrow('changed in another tab');
    await expect(stale.remove(doc.id)).rejects.toThrow('changed in another tab');
    const reopened = new Vault(store, crypto);
    await reopened.unlock('new passphrase 2');
    expect(reopened.list().map((e) => e.name)).toEqual(['a.docx']);
    expect(text(await reopened.read(doc.id))).toBe('a1');
  });

  test('a lock while the index is about to be saved never writes an empty one', async () => {
    for (let n = 1; ; n++) {
      const store = new HookedStore();
      const vault = new Vault(store, crypto);
      await vault.create(PASS);
      const kept = await vault.write('a.docx', bytes('a1'));
      let fired = false;
      store.arm(n, () => {
        fired = true;
        vault.lock();
      });
      await vault.write('b.docx', bytes('b1')).catch((error: unknown) => expect(error).toBeInstanceOf(VaultLockedError));
      if (!fired) break;
      const reopened = new Vault(store, crypto);
      await reopened.unlock(PASS);
      expect(text(await reopened.read(kept.id))).toBe('a1');
    }
  });

  /** Runs `hook` (once armed) while an operation of the vault is waiting for the store. */
  class HookedStore extends MemoryStore {
    private countdown = 0;
    private hook = (): void => undefined;

    /** Calls `hook` during the `n`th store operation from now. */
    arm(n: number, hook: () => void): void {
      this.countdown = n;
      this.hook = hook;
    }

    private step(): void {
      if (this.countdown > 0 && --this.countdown === 0) this.hook();
    }

    override async get(key: string): Promise<Uint8Array | null> {
      this.step();
      return super.get(key);
    }

    override async put(key: string, value: Uint8Array): Promise<void> {
      this.step();
      await super.put(key, value);
    }
  }

  test('a lock at any point of a passphrase change stops it or lets it finish, and never empties the library', async () => {
    const NEXT = 'new passphrase 2';
    const outcomes: string[] = [];
    for (let n = 1; ; n++) {
      const store = new HookedStore();
      const vault = new Vault(store, crypto);
      await vault.create(PASS);
      const a = await vault.write('a.docx', bytes('a1'));
      const locked = await vault.write('b.docx', bytes('b1'));
      await vault.lockDoc(locked.id, 'document passphrase');
      const before = [...store.blobs.keys()].sort();
      let fired = false;
      store.arm(n, () => {
        fired = true;
        vault.lock();
      });
      const result = await vault.changePassphrase(PASS, NEXT).then(() => 'new', (error: unknown) => error);
      if (!fired) break;
      if (result !== 'new') {
        // Nothing written, or nothing left of it.
        expect(result).toBeInstanceOf(VaultLockedError);
        expect([...store.blobs.keys()].sort()).toEqual(before);
      }
      outcomes.push(result === 'new' ? 'new' : 'old');
      expect(vault.unlocked).toBe(false);
      const reopened = new Vault(store, crypto);
      await reopened.unlock(result === 'new' ? NEXT : PASS);
      expect(text(await reopened.read(a.id))).toBe('a1');
      await reopened.openDoc(locked.id, 'document passphrase');
      expect(text(await reopened.read(locked.id))).toBe('b1');
    }
    expect(outcomes[0]).toBe('old');
    expect(outcomes.at(-1)).toBe('new');
    // One switch, at the commit.
    expect(outcomes.slice(outcomes.indexOf('new')).every((o) => o === 'new')).toBe(true);
  });

  test('a lock while the recovery key resets the passphrase does not sweep the documents', async () => {
    const store = new HookedStore();
    const vault = new Vault(store, crypto);
    const recovery = await vault.create(PASS);
    const a = await vault.write('a.docx', bytes('a1'));
    vault.lock();
    const fresh = new Vault(store, crypto);
    for (let n = 1; n <= 8; n++) {
      store.arm(n, () => fresh.lock());
      await fresh.resetWithRecoveryKey(recovery, `passphrase number ${n}`);
      store.arm(0, () => undefined);
      expect(text(await fresh.read(a.id))).toBe('a1');
      fresh.lock();
    }
  });

  test('a page closed at any step of a change of key: the next opening gives the new recovery key, or nothing changed', async () => {
    class CrashingStore extends MemoryStore {
      ops = 0;
      crashAt = Infinity;

      private step(): void {
        if (++this.ops >= this.crashAt) throw new Error('crash');
      }

      override async put(key: string, value: Uint8Array): Promise<void> {
        this.step();
        await super.put(key, value);
      }

      override async delete(key: string): Promise<void> {
        this.step();
        await super.delete(key);
      }
    }
    const outcomes: string[] = [];
    for (let n = 1, done = false; !done; n++) {
      const store = new CrashingStore();
      const vault = new Vault(store, crypto);
      await vault.createUnprotected();
      await vault.write('a.docx', bytes('a1'));
      store.ops = 0;
      store.crashAt = n;
      await vault.protect(PASS).catch(() => undefined);
      done = store.ops < n;
      store.crashAt = Infinity;
      const reopened = new Vault(store, crypto);
      const isNew = (await reopened.state()) === 'protected';
      await (isNew ? reopened.unlock(PASS) : reopened.openUnprotected());
      const notice = text(store.blobs.get('new-key.json') ?? new Uint8Array());
      const unseen = await reopened.unseenKey();
      if (isNew) {
        expect(unseen?.change).toBe('protected');
        const key = crypto.Identity.from_secret_key(unseen!.key);
        expect(key.recipient()).toBe(reopened.recipient());
        key.free();
        expect(notice).not.toContain(unseen!.key);
        expect(notice).not.toContain(reopened.recipient());
        expect(await reopened.unseenKey()).toEqual(unseen); // until the user has it
        await reopened.keyShown();
      } else {
        expect(unseen).toBeNull();
      }
      expect(await reopened.unseenKey()).toBeNull();
      expect(store.blobs.has('new-key.json')).toBe(false);
      outcomes.push(isNew ? 'new' : 'old');
    }
    expect(outcomes[0]).toBe('old');
    expect(outcomes.at(-1)).toBe('new');
    expect(outcomes.lastIndexOf('old')).toBeLessThan(outcomes.indexOf('new'));
  });

  test('a recovery key acknowledged while the library locks is given again', async () => {
    const { store, vault } = await fresh();
    const key = await vault.changePassphrase(PASS, 'new passphrase 2');
    await vault.close();
    await vault.keyShown();
    const reopened = new Vault(store, crypto);
    await reopened.unlock('new passphrase 2');
    expect(await reopened.unseenKey()).toEqual({ key, change: 'changed' });
  });

  test('a failed sweep after the commit does not make the change of key look refused', async () => {
    class UnlistableStore extends MemoryStore {
      broken = false;

      override async list(): Promise<string[]> {
        if (this.broken) throw new Error('cannot list');
        return super.list();
      }
    }
    const store = new UnlistableStore();
    const vault = new Vault(store, crypto);
    await vault.create(PASS);
    const a = await vault.write('a.docx', bytes('a1'));
    store.broken = true;
    const recovery = await vault.changePassphrase(PASS, 'new passphrase 2');
    expect(await vault.recoveryKey('new passphrase 2')).toBe(recovery);
    expect(text(await vault.read(a.id))).toBe('a1');
    // The old blob waits for the next unlock.
    const blobs = (): string[] => [...store.blobs.keys()].filter((k) => k.startsWith('docs/'));
    expect(blobs()).toHaveLength(2);
    store.broken = false;
    vault.lock();
    await new Vault(store, crypto).unlock('new passphrase 2');
    expect(blobs()).toHaveLength(1);
  });

  test('a refused write that reached the store anyway does not keep the old key writing', async () => {
    /** Reports a failure after storing the new identity, and cannot delete it. */
    class LyingStore extends MemoryStore {
      lying = false;

      override async put(key: string, value: Uint8Array): Promise<void> {
        await super.put(key, value);
        if (this.lying && key === 'identity.pqb.next') throw new Error('put failed');
      }

      override async delete(key: string): Promise<void> {
        if (this.lying && key === 'identity.pqb.next') throw new Error('delete failed');
        await super.delete(key);
      }
    }
    const store = new LyingStore();
    const vault = new Vault(store, crypto);
    await vault.create(PASS);
    const a = await vault.write('a.docx', bytes('a1'));
    store.lying = true;
    await expect(vault.changePassphrase(PASS, 'new passphrase 2')).rejects.toThrow('put failed');
    expect(vault.unlocked).toBe(false);
    store.lying = false;
    const reopened = new Vault(store, crypto);
    await reopened.unlock('new passphrase 2');
    expect(text(await reopened.read(a.id))).toBe('a1');
  });

  test('a flipped byte is detected before decryption', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('x'.repeat(500)));
    const key = a.blob;
    const blob = store.blobs.get(key);
    if (!blob) throw new Error('blob not stored');
    blob[blob.length - 20] = (blob[blob.length - 20] ?? 0) ^ 1;
    await expect(vault.read(a.id)).rejects.toThrow('failed its integrity check');
  });

  test('swapped blobs are detected', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('alpha'));
    const b = await vault.write('b.docx', bytes('bravo'));
    const blobA = store.blobs.get(a.blob);
    const blobB = store.blobs.get(b.blob);
    if (!blobA || !blobB) throw new Error('blobs not stored');
    store.blobs.set(a.blob, blobB);
    store.blobs.set(b.blob, blobA);
    await expect(vault.read(a.id)).rejects.toThrow('failed its integrity check');
    await expect(vault.read(b.id)).rejects.toThrow('failed its integrity check');
  });

  test('only pqbox ciphertext reaches storage', async () => {
    const { store, vault } = await fresh();
    await vault.write('secret.docx', bytes('top secret plaintext'));
    const keys = [...store.blobs.keys()].sort();
    expect(keys).toHaveLength(3);
    expect(keys).toContain('identity.pqb');
    expect(keys).toContain('index.pqb');
    for (const [key, blob] of store.blobs) {
      // The key is wrapped by the passphrase; the index and the documents are sealed to the key.
      expect(key === 'identity.pqb' ? isPassphraseFile(blob) : isSealedBox(blob)).toBe(true);
      expect(text(blob)).not.toContain('top secret plaintext');
      expect(text(blob)).not.toContain('secret.docx');
    }
  });

  test('an interrupted replace keeps the previous version readable', async () => {
    const store = new FailingIndexStore();
    const vault = new Vault(store, crypto);
    await vault.create(PASS);
    const a = await vault.write('a.docx', bytes('version one'));
    store.failIndex = true;
    await expect(vault.write('a.docx', bytes('version two'), a.id)).rejects.toThrow('index put failed');
    store.failIndex = false;
    expect(text(await vault.read(a.id))).toBe('version one');
    vault.lock();
    const reopened = new Vault(store, crypto);
    await reopened.unlock(PASS);
    expect(text(await reopened.read(a.id))).toBe('version one');
  });

  test('a document that could not be deleted is still there, and can be deleted again', async () => {
    const store = new FailingIndexStore();
    const vault = new Vault(store, crypto);
    await vault.create(PASS);
    const a = await vault.write('a.docx', bytes('one'));
    store.failIndex = true;
    await expect(vault.remove(a.id)).rejects.toThrow('index put failed');
    expect(vault.list().map((e) => e.name)).toEqual(['a.docx']);
    expect(text(await vault.read(a.id))).toBe('one');
    store.failIndex = false;
    await vault.remove(a.id);
    expect(vault.list()).toEqual([]);
  });

  test('a replace keeps the old blob as a version and unlock sweeps only orphans', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('one'));
    const b = await vault.write('a.docx', bytes('two'), a.id);
    expect(b.blob).not.toBe(a.blob);
    expect(store.blobs.has(a.blob)).toBe(true);
    expect(b.versions.map((v) => v.blob)).toEqual([a.blob]);
    const orphan = `docs/${a.id}.deadbeef.pqb`;
    store.blobs.set(orphan, bytes('stale'));
    vault.lock();
    const reopened = new Vault(store, crypto);
    await reopened.unlock(PASS);
    expect(store.blobs.has(orphan)).toBe(false);
    expect(store.blobs.has(b.blob)).toBe(true);
    expect(store.blobs.has(a.blob)).toBe(true);
    expect(text(await reopened.read(a.id))).toBe('two');
    expect(text(await reopened.readVersion(a.id, 0))).toBe('one');
  });

  test('history keeps the last ten versions, newest first', async () => {
    const { store, vault } = await fresh();
    const first = await vault.write('a.docx', bytes('v0'));
    const blobs = [first.blob];
    for (let n = 1; n <= MAX_VERSIONS + 2; n++) {
      blobs.push((await vault.write('a.docx', bytes(`v${n}`), first.id)).blob);
    }
    const versions = vault.versions(first.id);
    expect(MAX_VERSIONS).toBe(10);
    expect(versions).toHaveLength(10);
    expect(text(await vault.readVersion(first.id, 0))).toBe(`v${MAX_VERSIONS + 1}`);
    expect(text(await vault.readVersion(first.id, 9))).toBe('v2');
    expect(text(await vault.read(first.id))).toBe(`v${MAX_VERSIONS + 2}`);
    // The two oldest blobs are gone from storage, the rest are all kept.
    expect(store.blobs.has(blobs[0] ?? '')).toBe(false);
    expect(store.blobs.has(blobs[1] ?? '')).toBe(false);
    for (const blob of blobs.slice(2)) expect(store.blobs.has(blob)).toBe(true);
    await expect(vault.readVersion(first.id, 10)).rejects.toThrow('no such version');
  });

  test('an hour of automatic saves keeps the document as it was before, and not only the last minutes', async () => {
    const { store, vault } = await fresh();
    const MINUTE = 60_000;
    const start = Date.now();
    const at = (ms: number): void => {
      setSystemTime(new Date(start + ms));
    };
    try {
      const doc = await vault.write('a.docx', bytes('yesterday'));
      for (let half = 1; half <= 120; half++) {
        at(24 * 60 * MINUTE + half * (MINUTE / 2));
        await vault.write('a.docx', bytes(`minute ${half / 2}`), doc.id);
      }
      const versions = vault.versions(doc.id);
      expect(versions).toHaveLength(MAX_VERSIONS);
      expect(text(await vault.readVersion(doc.id, MAX_VERSIONS - 1))).toBe('yesterday');
      expect(text(await vault.readVersion(doc.id, 0))).toBe('minute 59.5');
      expect(versions.map((v) => v.modified)).toEqual(versions.map((v) => v.modified).sort((a, b) => b - a));
      const ages = versions.map((v) => (Date.now() - v.modified) / MINUTE);
      expect(ages.filter((age) => age > 10 && age < 61).length).toBeGreaterThanOrEqual(2);
      // Nothing dropped from the history stays in storage.
      expect([...store.blobs.keys()].filter((key) => key.startsWith('docs/'))).toHaveLength(MAX_VERSIONS + 1);
    } finally {
      setSystemTime();
    }
  });

  test('readVersion checks integrity', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('x'.repeat(300)));
    await vault.write('a.docx', bytes('newer'), a.id);
    const blob = store.blobs.get(a.blob);
    if (!blob) throw new Error('blob not stored');
    blob[blob.length - 10] = (blob[blob.length - 10] ?? 0) ^ 1;
    await expect(vault.readVersion(a.id, 0)).rejects.toThrow('version 1 of "a.docx" failed its integrity check');
  });

  test('restoreVersion makes a new current version', async () => {
    const { vault } = await fresh();
    const a = await vault.write('a.docx', bytes('one'));
    await vault.write('a.docx', bytes('two'), a.id);
    const restored = await vault.restoreVersion(a.id, 0);
    expect(restored.id).toBe(a.id);
    expect(text(await vault.read(a.id))).toBe('one');
    expect(restored.versions).toHaveLength(2);
    expect(text(await vault.readVersion(a.id, 0))).toBe('two');
    expect(text(await vault.readVersion(a.id, 1))).toBe('one');
  });

  test('a version picked by its blob survives a newer write', async () => {
    const { vault } = await fresh();
    const a = await vault.write('a.docx', bytes('one'));
    await vault.write('a.docx', bytes('two'), a.id);
    const picked = vault.versions(a.id)[0]!.blob;
    // A flush or an autosave lands between the listing and the restore.
    await vault.write('a.docx', bytes('three'), a.id);
    expect(text(await vault.readVersion(a.id, picked))).toBe('one');
    const restored = await vault.restoreVersion(a.id, picked);
    expect(text(await vault.read(restored.id))).toBe('one');
    expect(text(await vault.readVersion(a.id, 0))).toBe('three');
  });

  test('a version evicted from the history is refused by blob', async () => {
    const { vault } = await fresh();
    const a = await vault.write('a.docx', bytes('v0'));
    await vault.write('a.docx', bytes('v1'), a.id);
    const oldest = vault.versions(a.id)[0]!.blob;
    for (let n = 2; n <= MAX_VERSIONS + 1; n++) await vault.write('a.docx', bytes(`v${n}`), a.id);
    await expect(vault.readVersion(a.id, oldest)).rejects.toThrow('no such version');
    await expect(vault.restoreVersion(a.id, oldest)).rejects.toThrow('no such version');
    expect(text(await vault.read(a.id))).toBe(`v${MAX_VERSIONS + 1}`);
  });

  test('remove deletes every version blob', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('one'));
    const b = await vault.write('a.docx', bytes('two'), a.id);
    await vault.remove(a.id);
    expect(store.blobs.has(a.blob)).toBe(false);
    expect(store.blobs.has(b.blob)).toBe(false);
  });

  test('folders and office password survive writes and reloads', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('one'), undefined, { officePassword: 'secret' });
    const b = await vault.write('b.docx', bytes('two'));
    await vault.setFolder(a.id, ' Work ');
    await vault.setFolder(b.id, 'Archive');
    expect(vault.folders()).toEqual(['Archive', 'Work']);
    await vault.write('a.docx', bytes('one, edited'), a.id);
    expect(vault.entry(a.id)?.folder).toBe('Work');
    expect(vault.entry(a.id)?.officePassword).toBe('secret');
    await vault.setFolder(b.id, null);
    expect(vault.entry(b.id)?.folder).toBeUndefined();
    expect(vault.folders()).toEqual(['Work']);
    await expect(vault.setFolder(a.id, 'a/b')).rejects.toThrow('folder names cannot contain');
    vault.lock();
    const reopened = new Vault(store, crypto);
    await reopened.unlock(PASS);
    expect(reopened.entry(a.id)?.folder).toBe('Work');
    expect(reopened.entry(a.id)?.officePassword).toBe('secret');
    expect(reopened.folders()).toEqual(['Work']);
  });

  test('a version 1 index is migrated to version 2 on unlock', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('old.docx', bytes('from v0.1'));
    vault.lock();
    const wrapped = await store.get('identity.pqb');
    if (!wrapped) throw new Error('no identity');
    const identity = crypto.Identity.unlock(wrapped, PASS);
    const v1 = { version: 1, docs: [{ id: a.id, name: a.name, size: a.size, created: a.created, modified: a.modified, sha256: a.sha256, blob: a.blob }] };
    await store.put('index.pqb', identity.encrypt(bytes(JSON.stringify(v1))));
    const reopened = new Vault(store, crypto);
    await reopened.unlock(PASS);
    expect(reopened.list()).toEqual([{ ...a, versions: [] }]);
    expect(text(await reopened.read(a.id))).toBe('from v0.1');
    const index = await store.get('index.pqb');
    if (!index) throw new Error('no index');
    const saved = JSON.parse(text(identity.decrypt(index))) as { version: number; docs: { versions: unknown[] }[] };
    identity.free();
    expect(saved.version).toBe(2);
    expect(saved.docs[0]?.versions).toEqual([]);
  });

  test('close waits for a pending write before locking', async () => {
    const { vault } = await fresh();
    const pending = vault.write('a.docx', bytes('saved'));
    const closed = vault.close();
    const entry = await pending;
    await closed;
    expect(entry.name).toBe('a.docx');
    expect(vault.unlocked).toBe(false);
  });

  test('recovery key resets the passphrase', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('rescued'));
    await expect(vault.recoveryKey('wrong passphrase!')).rejects.toThrow();
    const key = await vault.recoveryKey(PASS);
    expect(key).toMatch(/^UFFCAgIC[A-Za-z0-9+/]+={0,2}$/);
    vault.lock();
    // The key alone, as `pqbox open --key` reads it.
    const file = recoveryKeyFile(key);
    expect(file).toBe(`${key}\n`);
    expect(parseRecoveryKey(file)).toBe(key);
    expect(parseRecoveryKey(`notes\n  ${key}  \n`)).toBe(key);
    expect(parseRecoveryKey('AGE-SECRET-KEY-1QQQQ')).toBeNull();
    const reopened = new Vault(store, crypto);
    await reopened.resetWithRecoveryKey(file, 'brand new passphrase');
    expect(reopened.unlocked).toBe(true);
    expect(text(await reopened.read(a.id))).toBe('rescued');
    reopened.lock();
    const again = new Vault(store, crypto);
    await expect(again.unlock(PASS)).rejects.toThrow('wrong passphrase');
    await again.unlock('brand new passphrase');
    expect(text(await again.read(a.id))).toBe('rescued');
  });

  test('a foreign or malformed recovery key changes nothing', async () => {
    const { store, vault } = await fresh();
    vault.lock();
    const before = store.blobs.get('identity.pqb');
    const other = crypto.Identity.generate();
    const foreignKey = other.secret_key();
    other.free();
    const target = new Vault(store, crypto);
    await expect(target.resetWithRecoveryKey(foreignKey, 'new passphrase!')).rejects.toThrow('does not open this vault');
    await expect(target.resetWithRecoveryKey('hello', 'new passphrase!')).rejects.toThrow('not a recovery key');
    expect(target.unlocked).toBe(false);
    expect(store.blobs.get('identity.pqb')).toBe(before);
    await target.unlock(PASS);
  });

  test('wipe deletes everything', async () => {
    const { store, vault } = await fresh();
    await vault.write('a.docx', bytes('gone'));
    await vault.wipe();
    expect(store.blobs.size).toBe(0);
    expect(vault.unlocked).toBe(false);
    expect(await vault.exists()).toBe(false);
  });

  test('a wipe cut short at any step leaves the whole library, or none and a new one can be made', async () => {
    /** Stops working at delete number `crashAt`; lists its files backwards when `reversed` (the browser gives no order). */
    class CrashingStore extends MemoryStore {
      deletes = 0;
      crashAt = Infinity;
      reversed = false;

      override async delete(key: string): Promise<void> {
        if (++this.deletes >= this.crashAt) throw new Error('crash');
        await super.delete(key);
      }

      override async list(): Promise<string[]> {
        const keys = await super.list();
        return this.reversed ? keys.reverse() : keys;
      }
    }
    const built = new MemoryStore();
    const vault = new Vault(built, crypto);
    await vault.create(PASS);
    const a = await vault.write('a.docx', bytes('a1'));
    await vault.write('b.docx', bytes('b1'));
    await vault.addPasskey(new Uint8Array(32).fill(7), { credentialId: 'id', salt: 'salt' });
    for (const reversed of [false, true]) {
      for (let n = 1, done = false; !done; n++) {
        const store = new CrashingStore();
        for (const [key, blob] of built.blobs) store.blobs.set(key, blob.slice());
        store.reversed = reversed;
        store.crashAt = n;
        done = await new Vault(store, crypto).wipe().then(() => true, () => false);
        store.crashAt = Infinity;
        const reopened = new Vault(store, crypto);
        if ((await reopened.state()) === 'protected') {
          await reopened.unlock(PASS);
          expect(text(await reopened.read(a.id))).toBe('a1');
          expect(reopened.list()).toHaveLength(2);
          await reopened.wipe();
        }
        // Protected or not, the new library starts empty, without the passkey of the old one.
        if (n % 2 === 0) await reopened.create('new passphrase 2');
        else await reopened.createUnprotected();
        expect(await reopened.passkey()).toBeNull();
        reopened.lock();
        const next = new Vault(store, crypto);
        if (n % 2 === 0) await next.unlock('new passphrase 2');
        else await next.openUnprotected();
        expect(next.list()).toEqual([]);
        expect([...store.blobs.keys()].filter((k) => k.startsWith('docs/'))).toEqual([]);
      }
    }
  });

  test('an unprotected library reopens without a passphrase', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    expect(await vault.state()).toBe('none');
    await vault.createUnprotected();
    expect(vault.unlocked).toBe(true);
    expect(vault.isProtected).toBe(false);
    expect(await vault.state()).toBe('open');
    expect(await vault.exists()).toBe(true);
    await expect(vault.createUnprotected()).rejects.toThrow('a vault already exists');
    const a = await vault.write('a.docx', bytes('open text'));
    expect(text(store.blobs.get('identity.key') ?? new Uint8Array())).toStartWith('UFFCAgIC');
    expect(store.blobs.has('identity.pqb')).toBe(false);
    vault.lock();
    const reopened = new Vault(store, crypto);
    await reopened.openUnprotected();
    expect(reopened.unlocked).toBe(true);
    expect(text(await reopened.read(a.id))).toBe('open text');
  });

  test('protect rotates the key, keeps the versions and shows a recovery key', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    const a = await vault.write('a.docx', bytes('v1'));
    await vault.write('a.docx', bytes('v2'), a.id);
    const oldKey = text(store.blobs.get('identity.key') ?? new Uint8Array());
    const recovery = await vault.protect(PASS);
    expect(parseRecoveryKey(recovery)).toBe(recovery);
    expect(recovery).not.toBe(oldKey);
    expect(vault.isProtected).toBe(true);
    expect(await vault.state()).toBe('protected');
    expect(store.blobs.has('identity.key')).toBe(false);
    expect([...store.blobs.keys()].filter((k) => k.endsWith('.next'))).toEqual([]);
    const old = crypto.Identity.from_secret_key(oldKey);
    for (const [key, blob] of store.blobs) {
      if (key.startsWith('docs/') || key === 'index.pqb') expect(() => old.decrypt(blob)).toThrow();
    }
    old.free();
    expect(text(await vault.read(a.id))).toBe('v2');
    expect(text(await vault.readVersion(a.id, 0))).toBe('v1');
    expect(await vault.recoveryKey(PASS)).toBe(recovery);
    vault.lock();
    const reopened = new Vault(store, crypto);
    await expect(reopened.openUnprotected()).rejects.toThrow('protected');
    await reopened.unlock(PASS);
    expect(text(await reopened.readVersion(a.id, 0))).toBe('v1');
  });

  test('a crash at any put of protect leaves a library that opens', async () => {
    class CrashingStore extends MemoryStore {
      puts = 0;
      crashAt = Infinity;

      override async put(key: string, value: Uint8Array): Promise<void> {
        if (++this.puts === this.crashAt) throw new Error('crash');
        await super.put(key, value);
      }
    }
    const build = async (): Promise<{ store: CrashingStore; vault: Vault; a: string; b: string }> => {
      const store = new CrashingStore();
      const vault = new Vault(store, crypto);
      await vault.createUnprotected();
      const a = await vault.write('a.docx', bytes('a1'));
      await vault.write('a.docx', bytes('a2'), a.id);
      const b = await vault.write('b.xlsx', bytes('b1'));
      store.puts = 0;
      return { store, vault, a: a.id, b: b.id };
    };
    const probe = await build();
    await probe.vault.protect(PASS);
    const total = probe.store.puts;
    expect(total).toBeGreaterThan(4);
    for (let n = 1; n <= total; n++) {
      const { store, vault, a, b } = await build();
      store.crashAt = n;
      await expect(vault.protect(PASS)).rejects.toThrow('crash');
      store.crashAt = Infinity;
      const reopened = new Vault(store, crypto);
      const state = await reopened.state();
      if (state === 'open') await reopened.openUnprotected();
      else if (state === 'protected') await reopened.unlock(PASS);
      else throw new Error(`no library after a crash at put ${n}`);
      expect(text(await reopened.read(a))).toBe('a2');
      expect(text(await reopened.readVersion(a, 0))).toBe('a1');
      expect(text(await reopened.read(b))).toBe('b1');
      expect([...store.blobs.keys()].filter((k) => k.endsWith('.next'))).toEqual([]);
    }
  });

  test('unprotect stores the key in the clear and drops the passkey', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('kept'));
    await vault.addPasskey(new Uint8Array(32).fill(7), { credentialId: 'id', salt: 'salt' });
    await expect(vault.unprotect('wrong passphrase!')).rejects.toThrow('wrong passphrase');
    expect(await vault.state()).toBe('protected');
    await vault.unprotect(PASS);
    expect(vault.isProtected).toBe(false);
    expect(await vault.state()).toBe('open');
    expect(await vault.passkey()).toBeNull();
    expect(store.blobs.has('identity.pqb')).toBe(false);
    expect(store.blobs.has('identity.passkey.pqb')).toBe(false);
    vault.lock();
    const reopened = new Vault(store, crypto);
    await reopened.openUnprotected();
    expect(text(await reopened.read(a.id))).toBe('kept');
  });

  test('a v0.2 vault opens as a protected library', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('old vault'));
    vault.lock();
    const reopened = new Vault(store, crypto);
    expect(await reopened.state()).toBe('protected');
    await reopened.unlock(PASS);
    expect(reopened.isProtected).toBe(true);
    expect(text(await reopened.read(a.id))).toBe('old vault');
  });

  test('a document lock round-trips and refuses a wrong passphrase', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    const a = await vault.write('a.docx', bytes('secret v1'));
    await vault.write('a.docx', bytes('secret v2'), a.id);
    const other = await vault.write('b.docx', bytes('plain'));
    const locked = await vault.lockDoc(a.id, 'doc pass');
    expect(locked.lock?.wrapped).toBeString();
    expect(vault.isDocOpen(a.id)).toBe(true);
    expect(vault.isDocOpen(other.id)).toBe(true);
    await vault.write('a.docx', bytes('secret v3'), a.id);
    expect(vault.entry(a.id)?.lock).toEqual(locked.lock);

    vault.forgetDocKeys();
    expect(vault.isDocOpen(a.id)).toBe(false);
    await expect(vault.read(a.id)).rejects.toThrow(DocLockedError);
    await expect(vault.readVersion(a.id, 0)).rejects.toThrow(DocLockedError);
    await expect(vault.write('a.docx', bytes('x'), a.id)).rejects.toThrow(DocLockedError);
    await expect(vault.restoreVersion(a.id, 0)).rejects.toThrow(DocLockedError);
    const wrong = vault.openDoc(a.id, 'not it');
    await expect(wrong).rejects.toThrow('wrong passphrase');
    await wrong.catch((error: unknown) => expect(error).not.toBeInstanceOf(DocLockedError));
    expect(vault.isDocOpen(a.id)).toBe(false);
    await vault.openDoc(a.id, 'doc pass');
    expect(text(await vault.read(a.id))).toBe('secret v3');

    await expect(vault.removeDocLock(a.id, 'not it')).rejects.toThrow('wrong passphrase');
    const unlocked = await vault.removeDocLock(a.id, 'doc pass');
    expect(unlocked.lock).toBeUndefined();
    vault.lock();
    const reopened = new Vault(store, crypto);
    await reopened.openUnprotected();
    expect(text(await reopened.read(a.id))).toBe('secret v3');
    expect(text(await reopened.readVersion(a.id, 1))).toBe('secret v1');
  });

  test('a locked document and its versions are unreadable without its key', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    const a = await vault.write('a.docx', bytes('one'));
    await vault.write('a.docx', bytes('two'), a.id);
    const locked = await vault.lockDoc(a.id, 'doc pass');
    vault.lock();
    expect(vault.isDocOpen(a.id)).toBe(false);
    const library = crypto.Identity.from_secret_key(text(store.blobs.get('identity.key') ?? new Uint8Array()));
    for (const blob of [locked.blob, ...locked.versions.map((v) => v.blob)]) {
      const ct = store.blobs.get(blob);
      if (!ct) throw new Error('blob missing');
      expect(() => library.decrypt(ct)).toThrow();
    }
    library.free();
    const reopened = new Vault(store, crypto);
    await reopened.openUnprotected();
    await expect(reopened.readVersion(a.id, 0)).rejects.toThrow(DocLockedError);
    // Protecting the library leaves the document lock as it is.
    await reopened.protect(PASS);
    await expect(reopened.read(a.id)).rejects.toThrow(DocLockedError);
    await reopened.openDoc(a.id, 'doc pass');
    expect(text(await reopened.readVersion(a.id, 0))).toBe('one');
  });

  test('forgetDocKey frees one locked document key only', async () => {
    const vault = new Vault(new MemoryStore(), crypto);
    await vault.createUnprotected();
    const a = await vault.write('a.docx', bytes('a'));
    const b = await vault.write('b.docx', bytes('b'));
    await vault.lockDoc(a.id, 'doc pass a');
    await vault.lockDoc(b.id, 'doc pass b');
    vault.forgetDocKey(a.id);
    expect(vault.isDocOpen(a.id)).toBe(false);
    await expect(vault.read(a.id)).rejects.toThrow(DocLockedError);
    expect(text(await vault.read(b.id))).toBe('b');
    // Forgetting a key not in memory, or of an unlocked document, does nothing.
    vault.forgetDocKey(a.id);
    vault.forgetDocKey('no-such-id');
  });

  test('recipientFor is the document key of a locked document', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    const a = await vault.write('a.docx', bytes('a'));
    expect(vault.recipientFor(a.id)).toBe(vault.recipient());
    await vault.lockDoc(a.id, 'doc pass');
    expect(vault.recipientFor(a.id)).not.toBe(vault.recipient());
    const ct = crypto.encrypt_to(vault.recipientFor(a.id), bytes('on disk'));
    expect(text(vault.decryptFor(a.id, ct))).toBe('on disk');
    expect(() => vault.decryptForVault(ct)).toThrow();
    vault.forgetDocKey(a.id);
    expect(() => vault.recipientFor(a.id)).toThrow(DocLockedError);
  });

  test('a crash at any put or delete of unprotect leaves no clear key beside a protected library', async () => {
    class CrashingStore extends MemoryStore {
      ops = 0;
      crashAt = Infinity;

      override async put(key: string, value: Uint8Array): Promise<void> {
        if (++this.ops === this.crashAt) throw new Error('crash');
        await super.put(key, value);
      }

      override async delete(key: string): Promise<void> {
        if (++this.ops === this.crashAt) throw new Error('crash');
        await super.delete(key);
      }
    }
    const build = async (): Promise<{ store: CrashingStore; vault: Vault; a: string }> => {
      const store = new CrashingStore();
      const vault = new Vault(store, crypto);
      await vault.create(PASS);
      const a = await vault.write('a.docx', bytes('kept'));
      await vault.addPasskey(new Uint8Array(32).fill(7), { credentialId: 'id', salt: 'salt' });
      store.ops = 0;
      return { store, vault, a: a.id };
    };
    const probe = await build();
    await probe.vault.unprotect(PASS);
    const total = probe.store.ops;
    expect(total).toBe(4);
    for (let n = 1; n <= total; n++) {
      const { store, vault, a } = await build();
      store.crashAt = n;
      await expect(vault.unprotect(PASS)).rejects.toThrow('crash');
      store.crashAt = Infinity;
      const reopened = new Vault(store, crypto);
      const state = await reopened.state();
      if (store.blobs.has('identity.key')) {
        expect(state).toBe('open');
        expect(store.blobs.has('identity.pqb')).toBe(false);
        expect(store.blobs.has('identity.passkey.pqb')).toBe(false);
        expect(store.blobs.has('passkey.json')).toBe(false);
        await reopened.openUnprotected();
      } else {
        expect(state).toBe('protected');
        await reopened.unlock(PASS);
      }
      expect(text(await reopened.read(a))).toBe('kept');
    }
  });

  test('a failure after protect decided its commit closes the vault; reopening keeps every write', async () => {
    class CommitFailStore extends MemoryStore {
      failNextIndex = false;

      override async put(key: string, value: Uint8Array): Promise<void> {
        if (this.failNextIndex && key === 'index.pqb' && this.blobs.has('identity.pqb.next')) {
          this.failNextIndex = false;
          throw new Error('quota exceeded');
        }
        await super.put(key, value);
      }
    }
    const store = new CommitFailStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    const a = await vault.write('a.docx', bytes('a1'));
    await vault.write('a.docx', bytes('a2'), a.id);
    store.failNextIndex = true;
    await expect(vault.protect(PASS)).rejects.toThrow('quota exceeded');
    await expect(vault.write('b.docx', bytes('late'))).rejects.toThrow(VaultLockedError);
    const reopened = new Vault(store, crypto);
    expect(await reopened.state()).toBe('protected');
    await reopened.unlock(PASS);
    expect(text(await reopened.read(a.id))).toBe('a2');
    expect(text(await reopened.readVersion(a.id, 0))).toBe('a1');
    expect(reopened.list().map((e) => e.name)).toEqual(['a.docx']);
  });
});

describe('orphan sweep', () => {
  test('only docs/*.pqb blobs can be swept', () => {
    expect(isSweepable('docs/a.0011.pqb')).toBe(true);
    expect(isSweepable('docs/0b1e5a3c-58f0-4b9e-9a8e-2f6c1d2e3f40.0123456789abcdef.age')).toBe(false);
    expect(isSweepable('docs/a.0011.pqb.age')).toBe(false);
    expect(isSweepable('docs/notes.txt')).toBe(false);
    expect(isSweepable('docs/sub/a.pqb')).toBe(false);
    expect(isSweepable('index.pqb')).toBe(false);
    expect(isSweepable('identity.age')).toBe(false);
  });

  test('unlock removes unnamed .pqb blobs and leaves every other file under docs/', async () => {
    const { store, vault } = await fresh();
    const a = await vault.write('a.docx', bytes('kept'));
    const orphan = `docs/${a.id}.deadbeef.pqb`;
    const others = ['docs/0b1e5a3c-58f0-4b9e-9a8e-2f6c1d2e3f40.0123456789abcdef.age', 'docs/notes.txt', 'docs/sub/x.pqb'];
    store.blobs.set(orphan, bytes('stale'));
    for (const key of others) store.blobs.set(key, bytes('other'));
    vault.lock();
    await vault.unlock(PASS);
    expect(store.blobs.has(orphan)).toBe(false);
    for (const key of others) expect(text(store.blobs.get(key)!)).toBe('other');
    expect(text(await vault.read(a.id))).toBe('kept');
  });
});

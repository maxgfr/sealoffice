// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { type DiskHandle, DiskLinks, type HandleStore } from '../src/diskfile';
import { OLD_KEY_FILES } from '../src/settings';
import { MemoryStore } from '../src/store';
import { Vault } from '../src/vault';
import { crypto } from './seal';

// bun ignores bunfig's [test] timeout, and the default is reset per file: Argon2id needs the intended 120 s.
setDefaultTimeout(120_000);

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A file on a fake disk, with a permission the test can revoke. */
class FakeHandle implements DiskHandle {
  content = new Uint8Array(0);
  permission: PermissionState = 'granted';
  grantOnRequest = true;
  requests = 0;

  constructor(readonly name: string) {}

  async getFile(): Promise<Blob> {
    return new Blob([new Uint8Array(this.content)]);
  }

  async createWritable(): Promise<{ write(data: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void> }> {
    if (this.permission !== 'granted') throw new Error('NotAllowedError');
    let pending = new Uint8Array(0);
    return {
      write: async (data) => {
        pending = data.slice();
      },
      close: async () => {
        this.content = pending;
      },
    };
  }

  async queryPermission(): Promise<PermissionState> {
    return this.permission;
  }

  async requestPermission(): Promise<PermissionState> {
    this.requests++;
    if (this.grantOnRequest) this.permission = 'granted';
    return this.permission;
  }
}

class MemoryHandles implements HandleStore {
  readonly map = new Map<string, DiskHandle>();
  async get(id: string): Promise<DiskHandle | undefined> {
    return this.map.get(id);
  }
  async put(id: string, handle: DiskHandle): Promise<void> {
    this.map.set(id, handle);
  }
  async delete(id: string): Promise<void> {
    this.map.delete(id);
  }
  async keys(): Promise<string[]> {
    return [...this.map.keys()];
  }
}

describe('protecting the library', () => {
  test('linked files no longer open with the key that was in the clear', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    const links = new DiskLinks(new MemoryHandles(), vault, crypto);
    const linked = await vault.write('a.docx', bytes('A'));
    const blocked = await vault.write('b.docx', bytes('B'));
    const disk = new FakeHandle('a.docx.pqb');
    const refused = new FakeHandle('b.docx.pqb');
    await links.link(linked.id, disk, bytes('A'));
    await links.link(blocked.id, refused, bytes('B'));
    const clear = crypto.Identity.from_secret_key(new TextDecoder().decode((await store.get('identity.key'))!));
    expect(clear.decrypt(disk.content)).toEqual(bytes('A'));

    const recovery = await vault.protect('vault passphrase');
    refused.permission = 'prompt';
    refused.grantOnRequest = false;
    expect(await links.rewriteAll(vault)).toEqual(['b.docx']);
    expect(() => clear.decrypt(disk.content)).toThrow();
    // The new recovery key opens the file, as the README says.
    expect(crypto.Identity.from_secret_key(recovery).decrypt(disk.content)).toEqual(bytes('A'));
  });

  test('a .pqb file no longer linked opens with the key offered before protecting, not with the new one', async () => {
    const vault = new Vault(new MemoryStore(), crypto);
    await vault.createUnprotected();
    const links = new DiskLinks(new MemoryHandles(), vault, crypto);
    const doc = await vault.write('a.docx', bytes('A'));
    const disk = new FakeHandle('a.docx.pqb');
    await links.link(doc.id, disk, bytes('A'));
    await links.unlink(doc.id);
    const offered = await vault.clearKey();
    const recovery = await vault.protect('vault passphrase');
    expect(await links.rewriteAll(vault)).toEqual([]);
    expect(() => crypto.Identity.from_secret_key(recovery).decrypt(disk.content)).toThrow();
    expect(crypto.Identity.from_secret_key(offered).decrypt(disk.content)).toEqual(bytes('A'));
    // A protected library gives its key for the passphrase only.
    await expect(vault.clearKey()).rejects.toThrow('the library is protected');
  });

  test('after a passphrase change, linked files no longer open with the old recovery key', async () => {
    const vault = new Vault(new MemoryStore(), crypto);
    const old = crypto.Identity.from_secret_key(await vault.create('vault passphrase'));
    const links = new DiskLinks(new MemoryHandles(), vault, crypto);
    const linked = await vault.write('a.docx', bytes('A'));
    const disk = new FakeHandle('a.docx.pqb');
    await links.link(linked.id, disk, bytes('A'));
    expect(old.decrypt(disk.content)).toEqual(bytes('A'));
    const recovery = await vault.changePassphrase('vault passphrase', 'another passphrase');
    expect(await links.rewriteAll(vault)).toEqual([]);
    expect(() => old.decrypt(disk.content)).toThrow();
    expect(crypto.Identity.from_secret_key(recovery).decrypt(disk.content)).toEqual(bytes('A'));
  });

  test('a file two documents are linked to keeps the content saved last', async () => {
    const { vault, links } = await setup();
    const disk = new FakeHandle('a.docx.pqb');
    const first = await vault.write('a.docx', bytes('A'));
    await links.link(first.id, disk, bytes('A'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await vault.write('a (2).docx', bytes('A'));
    await links.link(second.id, disk, bytes('A'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await vault.write('a.docx', bytes('edited last'), first.id);
    await links.write(first.id, bytes('edited last'));
    await vault.changePassphrase('vault passphrase', 'another passphrase');
    expect(await links.rewriteAll(vault)).toEqual([]);
    expect(vault.decryptForVault(disk.content)).toEqual(bytes('edited last'));
  });

  test('renaming a document does not put its content in a file another one was saved to since', async () => {
    const { vault, links } = await setup();
    const disk = new FakeHandle('a.docx.pqb');
    const renamed = await vault.write('a.docx', bytes('older'));
    await links.link(renamed.id, disk, bytes('older'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const last = await vault.write('a (2).docx', bytes('saved last'));
    await links.link(last.id, disk, bytes('saved last'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await vault.rename(renamed.id, 'b.docx')).modified).toBe(renamed.modified);
    await vault.changePassphrase('vault passphrase', 'another passphrase');
    expect(await links.rewriteAll(vault)).toEqual([]);
    expect(vault.decryptForVault(disk.content)).toEqual(bytes('saved last'));
  });

  test('a .pqb file no longer linked still needs the old recovery key after a passphrase change, and the dialogs say so', async () => {
    const vault = new Vault(new MemoryStore(), crypto);
    const old = crypto.Identity.from_secret_key(await vault.create('vault passphrase'));
    const links = new DiskLinks(new MemoryHandles(), vault, crypto);
    const doc = await vault.write('a.docx', bytes('A'));
    const disk = new FakeHandle('a.docx.pqb');
    await links.link(doc.id, disk, bytes('A'));
    await links.unlink(doc.id);
    const recovery = await vault.changePassphrase('vault passphrase', 'another passphrase');
    expect(await links.rewriteAll(vault)).toEqual([]);
    expect(() => crypto.Identity.from_secret_key(recovery).decrypt(disk.content)).toThrow();
    expect(old.decrypt(disk.content)).toEqual(bytes('A'));
    const source = await Bun.file(new URL('../src/settings.ts', import.meta.url)).text();
    expect(OLD_KEY_FILES).toMatch(/Keep the old recovery key for the \.pqb files saved on disk before the change/);
    expect(source.split('${OLD_KEY_FILES}')).toHaveLength(3); // the form, and the notice after the change
  });
});

async function setup(): Promise<{ vault: Vault; handles: MemoryHandles; links: DiskLinks }> {
  const vault = new Vault(new MemoryStore(), crypto);
  await vault.create('vault passphrase');
  const handles = new MemoryHandles();
  return { vault, handles, links: new DiskLinks(handles, vault, crypto) };
}

describe('disk links', () => {
  test('a linked file is rewritten encrypted to the vault key, readable with the recovery key', async () => {
    const { vault, links } = await setup();
    const handle = new FakeHandle('a.docx.pqb');
    await links.link('doc-1', handle, bytes('first'));
    expect(links.isLinked('doc-1')).toBe(true);
    expect(crypto.is_sealed_box(handle.content)).toBe(true);
    await links.write('doc-1', bytes('second'));
    const key = await vault.recoveryKey('vault passphrase');
    const identity = crypto.Identity.from_secret_key(key);
    expect(new TextDecoder().decode(identity.decrypt(handle.content))).toBe('second');
    identity.free();
    expect(links.tryVaultKey(await links.read(handle))).toEqual(bytes('second'));
  });

  test('unlinked documents are not written; links survive a reload of the store', async () => {
    const { vault, handles, links } = await setup();
    await links.write('nothing', bytes('x'));
    const handle = new FakeHandle('b.pqb');
    await links.link('doc-2', handle, bytes('one'));
    const again = new DiskLinks(handles, vault, crypto);
    await again.load();
    expect(again.isLinked('doc-2')).toBe(true);
    await again.unlink('doc-2');
    expect(again.isLinked('doc-2')).toBe(false);
    await again.write('doc-2', bytes('ignored'));
    expect(handles.map.size).toBe(0);
  });

  test('a lost permission is asked again; a refusal is an error', async () => {
    const { links } = await setup();
    const handle = new FakeHandle('c.pqb');
    await links.link('doc-3', handle, bytes('one'));
    handle.permission = 'prompt';
    await links.write('doc-3', bytes('two'));
    expect(handle.requests).toBe(1);
    handle.permission = 'prompt';
    handle.grantOnRequest = false;
    await expect(links.write('doc-3', bytes('three'))).rejects.toThrow('no permission to write "c.pqb"');
  });

  test('a file for another key is not opened with the vault key', async () => {
    const { links } = await setup();
    const passphraseFile = crypto.encrypt_passphrase(bytes('elsewhere'), 'pw');
    expect(links.tryVaultKey(passphraseFile)).toBeNull();
    const other = crypto.Identity.generate();
    expect(links.tryVaultKey(other.encrypt(bytes('elsewhere')))).toBeNull();
    other.free();
  });

  test('a locked linked document is written to disk for its own key, not the library key', async () => {
    const store = new MemoryStore();
    const vault = new Vault(store, crypto);
    await vault.createUnprotected();
    const handles = new MemoryHandles();
    const links = new DiskLinks(handles, vault, crypto);
    const entry = await vault.write('a.docx', bytes('first'));
    const handle = new FakeHandle('a.docx.pqb');
    await links.link(entry.id, handle, bytes('first'));
    await vault.lockDoc(entry.id, 'doc pass');
    await links.write(entry.id, bytes('second'));
    const library = crypto.Identity.from_secret_key(new TextDecoder().decode(store.blobs.get('identity.key') ?? new Uint8Array()));
    expect(() => library.decrypt(handle.content)).toThrow();
    library.free();
    expect(new TextDecoder().decode(vault.decryptFor(entry.id, handle.content))).toBe('second');
    const wrapped = vault.entry(entry.id)?.lock?.wrapped ?? '';
    const docKey = crypto.Identity.unlock(Uint8Array.from(atob(wrapped), (c) => c.charCodeAt(0)), 'doc pass');
    expect(new TextDecoder().decode(docKey.decrypt(handle.content))).toBe('second');
    docKey.free();
  });
});

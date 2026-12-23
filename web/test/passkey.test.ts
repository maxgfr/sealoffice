// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { MemoryStore } from '../src/store';
import { base64url, fromBase64url, Vault } from '../src/vault';
import { crypto } from './seal';

// bun ignores bunfig's [test] timeout, and the default is reset per file: Argon2id needs the intended 120 s.
setDefaultTimeout(120_000);

const PASS = 'correct horse battery';
const INFO = { credentialId: 'Y3JlZGVudGlhbA', salt: 'c2FsdA' };
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);
const fakePrf = (seed: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + seed) & 0xff);

async function withPasskey(): Promise<{ store: MemoryStore; vault: Vault; id: string }> {
  const store = new MemoryStore();
  const vault = new Vault(store, crypto);
  await vault.create(PASS);
  const { id } = await vault.write('a.docx', bytes('via passkey'));
  await vault.addPasskey(fakePrf(1), INFO);
  vault.lock();
  return { store, vault, id };
}

describe('passkey', () => {
  test('base64url round trip; PRF outputs must be 32 bytes', async () => {
    const raw = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(fromBase64url(base64url(raw))).toEqual(raw);
    expect(base64url(raw)).not.toMatch(/[+/=]/);
    const { store } = await withPasskey();
    const vault = new Vault(store, crypto);
    expect(() => vault.unlockWithPrf(new Uint8Array(16))).toThrow('unexpected PRF output');
    await vault.unlock(PASS);
    await expect(vault.addPasskey(new Uint8Array(31), INFO)).rejects.toThrow('unexpected PRF output');
  });

  test('the PRF output unlocks; another output does not', async () => {
    const { store, id } = await withPasskey();
    const vault = new Vault(store, crypto);
    expect(await vault.passkey()).toEqual(INFO);
    await expect(vault.unlockWithPrf(fakePrf(2))).rejects.toThrow('this passkey does not open this library');
    expect(vault.unlocked).toBe(false);
    await vault.unlockWithPrf(fakePrf(1));
    expect(text(await vault.read(id))).toBe('via passkey');
    const wrapped = store.blobs.get('identity.passkey.pqb');
    if (!wrapped) throw new Error('no passkey copy');
    // A pqbox XChaCha20-Poly1305 object, not the key in the clear.
    expect([...wrapped.slice(0, 6)]).toEqual([0x50, 0x51, 0x42, 0x02, 0x31, 0x01]);
    expect(text(wrapped)).not.toContain('PQB\x02\x02');
    const tampered = wrapped.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    store.blobs.set('identity.passkey.pqb', tampered);
    await expect(new Vault(store, crypto).unlockWithPrf(fakePrf(1))).rejects.toThrow('this passkey does not open this library');
  });

  test('resetting the passphrase with the recovery key keeps the passkey working', async () => {
    const { store, id } = await withPasskey();
    const vault = new Vault(store, crypto);
    const key = await vault.recoveryKey(PASS);
    await vault.resetWithRecoveryKey(key, 'third passphrase');
    vault.lock();
    await vault.unlockWithPrf(fakePrf(1));
    expect(text(await vault.read(id))).toBe('via passkey');
  });

  test('changing the passphrase removes the passkey, whose copy is of the old key; it can be added again', async () => {
    const { store, id } = await withPasskey();
    const vault = new Vault(store, crypto);
    await vault.unlock(PASS);
    await vault.changePassphrase(PASS, 'second passphrase');
    expect(await vault.passkey()).toBeNull();
    expect(store.blobs.has('identity.passkey.pqb')).toBe(false);
    await vault.addPasskey(fakePrf(1), INFO);
    vault.lock();
    await vault.unlockWithPrf(fakePrf(1));
    expect(text(await vault.read(id))).toBe('via passkey');
  });

  test('removePasskey deletes both files', async () => {
    const { store } = await withPasskey();
    const vault = new Vault(store, crypto);
    await vault.unlockWithPrf(fakePrf(1));
    await vault.removePasskey();
    expect(store.blobs.has('passkey.json')).toBe(false);
    expect(store.blobs.has('identity.passkey.pqb')).toBe(false);
    expect(await vault.passkey()).toBeNull();
    vault.lock();
    await expect(vault.unlockWithPrf(fakePrf(1))).rejects.toThrow('no passkey for this vault');
  });

  test('a damaged passkey file does not stand in the way of the passphrase', async () => {
    const { store, id } = await withPasskey();
    store.blobs.set('passkey.json', bytes('{"credentialId":'));
    const vault = new Vault(store, crypto);
    // The lock screen asks this before it shows the passphrase field.
    expect(await vault.passkey()).toBeNull();
    await vault.unlock(PASS);
    expect(text(await vault.read(id))).toBe('via passkey');
  });

  test('addPasskey needs an unlocked vault', async () => {
    const { vault } = await withPasskey();
    await expect(vault.addPasskey(fakePrf(3), INFO)).rejects.toThrow('the vault is locked');
  });
});

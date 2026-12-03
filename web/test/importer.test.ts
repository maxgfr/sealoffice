// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { exportDocument } from '../src/exporter';
import { detect, importFile, isDocumentName, type AskSecret } from '../src/importer';
import { crypto } from './seal';

// bun ignores bunfig's [test] timeout, and the default is reset per file: Argon2id needs the intended 120 s.
setDefaultTimeout(120_000);

const docx = await Bun.file(
  new URL('../../vendor/ibis-office/test/benchmark/securities-registration-statement.docx', import.meta.url),
).bytes();

const answer = (secret: string | null): AskSecret => async () => secret;
const never: AskSecret = async () => {
  throw new Error('should not ask');
};

describe('importer', () => {
  test('detects passphrase files, sealed boxes, Office-encrypted and plain packages', () => {
    expect(detect(docx, crypto)).toBe('zip');
    expect(detect(crypto.encrypt_passphrase(docx, 'pw'), crypto)).toBe('passphrase');
    const identity = crypto.Identity.generate();
    expect(detect(identity.encrypt(docx), crypto)).toBe('sealed');
    identity.free();
    expect(detect(crypto.office_protect(docx, 'pw'), crypto)).toBe('office-encrypted');
    expect(detect(new TextEncoder().encode('hello'), crypto)).toBe('unknown');
  });

  test('plain documents pass through', async () => {
    const result = await importFile({ name: 'a.docx', bytes: docx }, crypto, never);
    expect(result?.name).toBe('a.docx');
    expect(result?.officePassword).toBeUndefined();
    expect(result?.bytes).toEqual(docx);
  });

  test('Office-encrypted files ask for the password', async () => {
    const file = { name: 'p.docx', bytes: crypto.office_protect(docx, 'office pw') };
    const imported = await importFile(file, crypto, answer('office pw'));
    expect(imported?.bytes).toEqual(docx);
    expect(imported?.officePassword).toBe('office pw');
    await expect(importFile(file, crypto, answer('nope'))).rejects.toThrow('wrong password');
    expect(await importFile(file, crypto, answer(null))).toBeNull();
  });

  test('passphrase files and sealed boxes, name without .pqb', async () => {
    const asked: string[] = [];
    const record = (secret: string): AskSecret => async ({ kind }) => {
      asked.push(kind);
      return secret;
    };
    const byPassphrase = await importFile({ name: 'r.docx.pqb', bytes: crypto.encrypt_passphrase(docx, 'file pw') }, crypto, record('file pw'));
    expect(byPassphrase?.name).toBe('r.docx');
    expect(byPassphrase?.bytes).toEqual(docx);

    const identity = crypto.Identity.generate();
    const key = identity.secret_key();
    const ct = crypto.encrypt_to(identity.recipient(), docx);
    identity.free();
    const byKey = await importFile({ name: 's.docx.pqb', bytes: ct }, crypto, record(key));
    expect(byKey?.bytes).toEqual(docx);
    // The recovery key file's text works too.
    expect((await importFile({ name: 's.docx.pqb', bytes: ct }, crypto, record(`${key}\n`)))?.bytes).toEqual(docx);
    expect(asked).toEqual(['passphrase', 'secret-key', 'secret-key']);

    await expect(importFile({ name: 'r.docx.pqb', bytes: crypto.encrypt_passphrase(docx, 'file pw') }, crypto, answer('bad')))
      .rejects.toThrow('wrong passphrase');
    const other = crypto.Identity.generate();
    await expect(importFile({ name: 's.docx.pqb', bytes: ct }, crypto, answer(other.secret_key())))
      .rejects.toThrow('not encrypted to this key');
    other.free();
    await expect(importFile({ name: 's.docx.pqb', bytes: ct }, crypto, answer('not a key'))).rejects.toThrow('not a sealoffice secret key');
    const tampered = ct.slice();
    tampered[100] = (tampered[100] ?? 0) ^ 1;
    await expect(importFile({ name: 's.docx.pqb', bytes: tampered }, crypto, answer(key))).rejects.toThrow('not encrypted to this key, or it was altered');
  });

  test('encrypted export of an Office-protected file needs both secrets', async () => {
    const office = exportDocument({ name: 'x.docx', bytes: docx }, 'office', 'inner', crypto);
    const sealed = exportDocument(office, 'encrypted', 'outer', crypto);
    expect(sealed.name).toBe('x.docx.pqb');
    const asks: string[] = [];
    const ask: AskSecret = async ({ kind }) => {
      asks.push(kind);
      return kind === 'passphrase' ? 'outer' : 'inner';
    };
    expect((await importFile(sealed, crypto, ask))?.bytes).toEqual(docx);
    expect(asks).toEqual(['passphrase', 'office-password']);
  });

  test('rejects unsupported names', async () => {
    expect(isDocumentName('a.DOCX')).toBe(true);
    expect(isDocumentName('a.pdf')).toBe(false);
    await expect(importFile({ name: 'a.pdf', bytes: docx }, crypto, never)).rejects.toThrow('not a supported document');
  });
});

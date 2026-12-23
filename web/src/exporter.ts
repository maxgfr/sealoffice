// SPDX-License-Identifier: AGPL-3.0-only
// Exports of a saved vault document, and the download itself.
import { ENCRYPTED_EXTENSION, type SealCrypto } from './crypto';
import { fileFamily } from './icons';
import { extension, type NamedBytes } from './importer';
import { canPdf, toPdf } from './pdf';
import { busy, button } from './ui';

export type ExportFormat = 'encrypted' | 'office' | 'plain' | 'pdf';

/** The Download menus' entries, in order. */
export const DOWNLOAD_FORMATS: readonly ExportFormat[] = ['plain', 'encrypted', 'office', 'pdf'];

const APPS = { docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint' } as const;

/** What a document named `name` is as a plain file, such as "Word file (.docx)": it holds the last changes. */
export function plainLabel(name: string): string {
  const ext = extension(name);
  const family = fileFamily(name);
  if (ext === 'csv') return 'CSV file (.csv)';
  return family === 'other' ? 'Plain file' : `${APPS[family]} file (.${ext})`;
}

/** A Download menu's entry for a document named `name`. */
export function downloadLabel(format: ExportFormat, name: string): string {
  switch (format) {
    case 'plain':
      return plainLabel(name);
    case 'encrypted':
      return 'Encrypted .pqb';
    case 'office':
      return 'Password-protected Office';
    case 'pdf':
      return 'PDF';
  }
}

/** Whether a document named `name` can be downloaded in `format`. */
export function canExport(format: ExportFormat, name: string): boolean {
  if (format === 'office') return canOfficeProtect(name);
  if (format === 'pdf') return canPdf(name);
  return true;
}

/**
 * The file to download for `doc` in `format`; `secret` is unused for plain.
 * PDF is converted asynchronously, by `toPdf` in ./pdf.
 */
export function exportDocument(doc: NamedBytes, format: Exclude<ExportFormat, 'pdf'>, secret: string, seal: SealCrypto): NamedBytes {
  switch (format) {
    case 'encrypted':
      return { name: `${doc.name}.${ENCRYPTED_EXTENSION}`, bytes: seal.encrypt_passphrase(doc.bytes, secret) };
    case 'office':
      return { name: doc.name, bytes: seal.office_protect(doc.bytes, secret) };
    case 'plain':
      return doc;
  }
}

/** Office protection only applies to OOXML packages, not CSV. */
export function canOfficeProtect(name: string): boolean {
  return !name.toLowerCase().endsWith('.csv');
}

/**
 * Converts `doc` to PDF in the page, behind a busy dialog, then downloads it.
 * Cancelled from the dialog, it rejects with an AbortError (see `isAbort`).
 */
export async function downloadPdf(doc: NamedBytes): Promise<void> {
  const file = await busy('Making the PDF…', 'A long document can take a few seconds. The first export also downloads the converter (about 18 MB).', (signal) => toPdf(doc, signal), true);
  download(file, 'application/pdf');
}

/** What a dialog about a document that was not saved offers: the document itself, as a file; null without one. */
export function rescueButton(file: NamedBytes | null): HTMLButtonElement | null {
  return file && button('Download it, not encrypted', () => download(file));
}

/** How long a file offered for download stays readable: iOS asks first whether to download, and reads it after. */
const KEEP_URL_MS = 60_000;

export function download(file: NamedBytes, type = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([new Uint8Array(file.bytes)], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), KEEP_URL_MS);
}

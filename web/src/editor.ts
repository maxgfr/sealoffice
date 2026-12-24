// SPDX-License-Identifier: AGPL-3.0-only
// Loads the ibisOffice editor wasm served at ./pkg/editor/.
import { fileFamily } from './icons';

export type BlankKind = 'docx' | 'xlsx' | 'pptx';

export interface EditorModule {
  default(init: { module_or_path: Response | Promise<Response> }): Promise<unknown>;
  /**
   * Starts the editor; only once per page. `assetBase` must be absolute.
   * Resolves once the editor is up: the other calls wait for it.
   */
  run(assetBase: string, fileName?: string, bytes?: Uint8Array): Promise<void>;
  blank_file(kind: BlankKind): Uint8Array;
  /** Whether the open document changed since it was loaded or last saved. */
  is_dirty(): boolean;
  /**
   * Starts the ⌘S save path and returns at once; the bytes reach
   * `ibisOfficeSaveFile` later. False when nothing is savable (no document,
   * no source or no name). Never call from inside an editor callback.
   */
  save_now(): boolean;
  /** Replaces the open document; read-only when the file cannot be parsed. */
  open_bytes(name: string, bytes: Uint8Array): void;
}

/** What the editor names a new file of each kind (see savetracker.ts): a save under one of them makes a new document. */
const NEW_NAMES: Record<BlankKind, string> = { docx: 'Document1.docx', xlsx: 'Book1.xlsx', pptx: 'Presentation1.pptx' };

/**
 * Shows the file `name` in place of the open document. A blank file goes first:
 * the editor does not tell the page that it cannot read a file, and keeps what
 * it shows, which would be the document before, maybe a locked one, taken for
 * the new one by the page around it.
 */
export function replaceDocument(editor: Pick<EditorModule, 'blank_file' | 'open_bytes'>, name: string, bytes: Uint8Array): void {
  const family = fileFamily(name);
  const kind = family === 'other' ? 'docx' : family;
  editor.open_bytes(NEW_NAMES[kind], editor.blank_file(kind));
  editor.open_bytes(name, bytes);
}

const base = (): URL => new URL('./pkg/editor/', location.href);

/** The absolute site root the editor fetches its assets from. */
export function assetBase(): string {
  return new URL('.', location.href).href.replace(/\/$/, '');
}

/** Downloads and instantiates the editor; `onProgress` gets 0..1, or null when the size is unknown. */
export async function loadEditor(onProgress: (fraction: number | null) => void): Promise<EditorModule> {
  const mod: EditorModule = await import(new URL('ibis_office_app.js', base()).href);
  await mod.default({ module_or_path: fetchWasm(onProgress) });
  return mod;
}

async function fetchWasm(onProgress: (fraction: number | null) => void): Promise<Response> {
  const url = new URL('ibis_office_app_bg.wasm', base());
  const [response, size] = await Promise.all([fetch(url), wasmSize(url)]);
  if (!response.ok) throw new Error(`${url.pathname}: HTTP ${response.status}`);
  const compressed = response.headers.has('Content-Encoding');
  const total = size > 0 ? size : compressed ? 0 : Number(response.headers.get('Content-Length'));
  if (!response.body || !(total > 0)) {
    onProgress(null);
    return response;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(Math.min(received / total, 1));
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new Response(bytes, { headers: { 'Content-Type': 'application/wasm' } });
}

/** What the page does with a file the editor saves (window.ibisOfficeSaveFile). */
export type SaveFile = (name: string, bytes: Uint8Array, saveAs: boolean) => Promise<string | null>;

/**
 * `save` as the editor calls it. The editor hands over a view on its wasm
 * memory, valid only during the call: the memory can grow (the view is then
 * empty) or be reused while an asynchronous save is still running. `save`
 * gets its own copy.
 */
export function editorSaveHandler(save: SaveFile): SaveFile {
  return (name, bytes, saveAs) => save(name, bytes.slice(), saveAs);
}

/** The uncompressed size the build writes next to the wasm, or 0. */
async function wasmSize(wasm: URL): Promise<number> {
  try {
    const response = await fetch(new URL(`${wasm.href}.size`));
    return response.ok ? Number((await response.text()).trim()) || 0 : 0;
  } catch {
    // Missing size file: progress falls back to Content-Length.
    return 0;
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
// The window functions the editor calls for File > Open, File > Save and
// File > Export > PDF.
import { type Autosaver, type FlushResult, SaveSignal } from './autosave';
import { editorSaveHandler } from './editor';
import { downloadPdf } from './exporter';
import { extension } from './importer';
import { alert, confirm, errorMessage, form, pickLocalFile } from './ui';
import type { Vault } from './vault';
import { SaveTracker } from './savetracker';
import type { OpenDoc } from './vaultview';
import { withExtension } from './docactions';
import type { BlankKind } from './editor';

interface PickedFile {
  name: string;
  bytes: Uint8Array;
}

declare global {
  interface Window {
    ibisOfficePickFile?: () => Promise<PickedFile | null>;
    ibisOfficeSaveFile?: (name: string, bytes: Uint8Array, saveAs: boolean) => Promise<string | null>;
    /** In place of the new tab the editor opens: `?new=<kind>` (File > New) or `''` (its logo). */
    ibisOfficeOpenTab?: (query: string) => void;
    ibisOfficePickIcc?: () => Promise<PickedFile | null>;
    ibisOfficeIccSave?: (name: string, bytes: Uint8Array) => void;
    ibisOfficeIccForget?: () => void;
    ibisOfficeIccLoad?: () => Promise<PickedFile | null>;
    ibisOfficeFontFetchText?: (url: string) => Promise<string>;
    ibisOfficeFontsInstalled?: () => Promise<{ file: string; size: number }[]>;
    ibisOfficeFontDownload?: (file: string, url: string, size: number) => Promise<number>;
    ibisOfficeFontsLoad?: () => Promise<Uint8Array[]>;
    ibisOfficeEmbedAction?: (kind: string, name: string, bytes?: Uint8Array) => void;
    /** File > Export > PDF: the editor's document, unsaved edits included. Rejects with what went wrong, or "cancelled". */
    ibisOfficeExportPdf?: (name: string, bytes: Uint8Array) => Promise<void>;
  }
}

/**
 * The editor's other window functions, so none is missing when it calls (one
 * it declares without `catch` throws inside the wasm). Nothing leaves the
 * page: the font list is empty, so the font setup never offers a download,
 * and a CMYK profile is kept for this page only, outside the library.
 */
export function installEditorHooks(): void {
  let icc: PickedFile | null = null;
  window.ibisOfficeFontFetchText = async () => '';
  window.ibisOfficeFontsInstalled = async () => [];
  window.ibisOfficeFontsLoad = async () => [];
  window.ibisOfficeFontDownload = () => Promise.reject(new Error('font downloads are off in sealoffice'));
  window.ibisOfficePickIcc = async () => {
    const file = await pickLocalFile('.icc,.icm');
    focusEditor();
    return file ? { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : null;
  };
  // A view on the wasm memory, valid only during the call: copied.
  window.ibisOfficeIccSave = (name, bytes) => {
    icc = { name, bytes: bytes.slice() };
  };
  window.ibisOfficeIccForget = () => {
    icc = null;
  };
  window.ibisOfficeIccLoad = async () => icc;
  // The embed buttons are off (no set_embed_options): never called.
  window.ibisOfficeEmbedAction = () => undefined;
  window.ibisOfficeExportPdf = exportPdfHandler(downloadPdf);
}

/**
 * `exportPdf` as the editor calls `ibisOfficeExportPdf`: with its own copy of
 * the bytes, a view on the wasm memory valid only during the call (see
 * `editorSaveHandler`). Focus goes back to the editor either way. A cancel
 * from the busy dialog rejects too, with "cancelled": the editor's status line
 * then reads "Couldn't export to PDF: cancelled", where resolving would claim
 * the PDF was exported.
 */
export function exportPdfHandler(exportPdf: (doc: PickedFile) => Promise<void>): (name: string, bytes: Uint8Array) => Promise<void> {
  return async (name, bytes) => {
    const doc = { name, bytes: bytes.slice() };
    try {
      await exportPdf(doc);
    } finally {
      focusEditor();
    }
  };
}

/**
 * `open` as the editor calls `ibisOfficeOpenTab`: with the kind of `?new=`, or
 * null for the bare page. Deferred: the editor calls from inside itself, and
 * `open` calls back into it.
 */
export function openTabHandler(open: (kind: BlankKind | null) => void): (query: string) => void {
  return (query) => {
    const kind = new URLSearchParams(query).get('new');
    setTimeout(() => open(kind === 'docx' || kind === 'xlsx' || kind === 'pptx' ? kind : null), 0);
  };
}

/** How long a lock waits for the linked files: the disk can be slow, or the browser asking for a permission. */
export const LINKED_WAIT_MS = 5_000;

export class Bridge {
  private readonly tracker: SaveTracker;
  /** Fires once each editor save has been written to the vault (or failed). */
  readonly saved = new SaveSignal();
  private afterSave: ((id: string, bytes: Uint8Array) => Promise<void>) | null = null;
  /** Settles once the linked files of every save so far are written, or failed. */
  private linked: Promise<unknown> = Promise.resolve();
  private name = '';
  private writing = 0;
  private notStored: PickedFile | null = null;

  /**
   * `pick` answers the editor's File > Open (null: nothing to open); `openTab`
   * its File > New (a kind) and its logo (null), which upstream opens in a new tab.
   */
  constructor(
    vault: Vault,
    private readonly pickDoc: () => Promise<OpenDoc | null>,
    private readonly openTab: (kind: BlankKind | null) => void,
  ) {
    this.tracker = new SaveTracker(vault, {
      askName: async (name) => {
        const chosen = await this.askName(name);
        focusEditor();
        return chosen;
      },
      confirmReplace: async (name) => {
        const replace = await confirm(`Replace "${name}"?`, 'A document with this name is already in the library.', 'Replace', true);
        focusEditor();
        return replace;
      },
    });
  }

  /** The library document last opened or saved, for the app bar's actions. */
  get current(): string | null {
    return this.tracker.currentId;
  }

  /** The name of the document in the editor. */
  get currentName(): string {
    return this.name;
  }

  /** Whether an editor save is being written to the library right now. */
  get saving(): boolean {
    return this.writing > 0;
  }

  /**
   * The editor's document as its last save handed it over, while the library
   * does not have it (storage full, for one): there is no other copy.
   */
  get unsaved(): PickedFile | null {
    return this.notStored;
  }

  install(): void {
    window.ibisOfficePickFile = () => this.pick();
    window.ibisOfficeSaveFile = editorSaveHandler((name, bytes, saveAs) => this.save(name, bytes, saveAs));
    // A new tab would boot another sealoffice (one tab per library), not a new file.
    window.ibisOfficeOpenTab = openTabHandler(this.openTab);
    installEditorHooks();
    window.ibisOfficeExportPdf = exportPdfHandler((doc) => downloadPdf({ ...doc, name: this.tracker.storedName(doc.name) }));
  }

  /** Runs after every successful vault save (linked disk files). */
  setAfterSave(hook: (id: string, bytes: Uint8Array) => Promise<void>): void {
    this.afterSave = hook;
  }

  /**
   * Before a lock, or before Home forgets the document's key: saves the open
   * document, then waits for its linked file, which needs that key; not for
   * ever, the library has the document.
   */
  async saveAll(autosaver: Pick<Autosaver, 'flush'>): Promise<FlushResult> {
    const result = await autosaver.flush();
    let timer = 0;
    const late = new Promise<void>((resolve) => {
      timer = window.setTimeout(() => {
        console.warn('a linked file was still being written at the lock');
        resolve();
      }, LINKED_WAIT_MS);
    });
    await Promise.race([this.linked, late]);
    clearTimeout(timer);
    return result;
  }

  /** Records the document about to be handed to the editor; the name to hand it over under. */
  track(doc: OpenDoc): string {
    this.name = doc.name;
    this.notStored = null;
    return this.tracker.opened(doc);
  }

  /** The library's name of the open document changed, not the one the editor has: its next save gives it. */
  renamed(name: string): void {
    this.name = name;
  }

  private async save(name: string, bytes: Uint8Array, saveAs: boolean): Promise<string | null> {
    this.writing++;
    const handed = { name: this.tracker.storedName(name), bytes };
    this.notStored = handed;
    try {
      const stored = await this.tracker.save(name, bytes, saveAs);
      if (this.notStored === handed) this.notStored = null;
      if (stored !== null) this.name = this.tracker.storedName(stored);
      const id = this.tracker.currentId;
      if (stored !== null && id !== null && this.afterSave) {
        // The vault copy is safe; a failing extra copy is reported without failing the save.
        const written = this.afterSave(id, bytes).catch((error: unknown) => {
          console.error(error);
          void alert('Linked file not updated', `The library has the document, but its file on disk was not updated: ${errorMessage(error)}`);
        });
        this.linked = Promise.all([this.linked, written]);
      }
      // After `linked` is set: a flush this ends goes on to wait for it.
      this.saved.emit({ name: stored });
      return stored;
    } catch (error) {
      this.saved.emit({ error });
      throw error;
    } finally {
      this.writing--;
    }
  }

  private async pick(): Promise<PickedFile | null> {
    const doc = await this.pickDoc();
    focusEditor();
    if (!doc) return null;
    return { name: this.track(doc), bytes: doc.bytes };
  }

  private async askName(name: string): Promise<string | null> {
    const ext = extension(name);
    const values = await form({
      title: 'Save as',
      fields: [{ name: 'name', label: 'File name', value: name }],
      submit: 'Save',
      validate: (v) => (withExtension(v.name ?? '', ext) === null ? `The name must end in .${ext}.` : null),
    });
    return values ? withExtension(values.name ?? '', ext) : null;
  }
}

/** Gives keyboard focus back to the editor's canvas. */
export function focusEditor(): void {
  document.querySelector<HTMLElement>('body > canvas')?.focus();
}

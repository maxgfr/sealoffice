// SPDX-License-Identifier: AGPL-3.0-only
// Decides which vault document an editor save lands in. The editor names every
// new file the same way ("Document1.docx", and templates too), so a file name
// alone never identifies a stored document: only the one document this page
// handed to the editor, or created from its last save, is ever replaced.
import { ChangedDocError, type DocEntry, type DocMeta } from './vault';

/** The vault operations a save needs. */
export interface SaveVault {
  entry(id: string): DocEntry | undefined;
  list(): DocEntry[];
  uniqueName(name: string): string;
  /** A null `name`: the one document `id` has when it is written. `asked`: rejects when `id` is no longer that one. */
  write(name: string | null, bytes: Uint8Array, id?: string, meta?: DocMeta, asked?: DocEntry): Promise<DocEntry>;
  isLockedGone(id: string): boolean;
}

export interface SavePrompts {
  /** The name to save under, or null when cancelled. */
  askName(name: string): Promise<string | null>;
  /** Whether to replace the existing document `name`. */
  confirmReplace(name: string): Promise<boolean>;
}

export interface CurrentDoc {
  id: string | null;
  name: string;
}

/** Names the editor gives a file that has never been saved (vendor i18n shell.tsv). */
const UNTITLED = new Set(
  ['Document1.docx', 'Book1.xlsx', 'Presentation1.pptx', '文書 1.docx', 'プレゼンテーション 1.pptx'].map((n) => n.toLowerCase()),
);

export function isUntitled(name: string): boolean {
  return UNTITLED.has(name.toLowerCase());
}

/**
 * The name the editor gets for the stored document `name`: its own, unless it
 * is one of `UNTITLED`. The editor would then name a new file made in its
 * place the same way, and their saves could not be told apart.
 */
function nameInEditor(name: string): string {
  if (!isUntitled(name)) return name;
  const dot = name.lastIndexOf('.');
  return `${name.slice(0, dot)} (library)${name.slice(dot)}`;
}

export class SaveTracker {
  /** `name` is the one the editor has. */
  private doc: CurrentDoc | null = null;

  constructor(
    private readonly vault: SaveVault,
    private readonly prompts: SavePrompts,
  ) {}

  /** The vault document the editor is showing, if it is stored. */
  get currentId(): string | null {
    return this.doc?.id ?? null;
  }

  /** Records the document about to be handed to the editor; the name to hand it over under. */
  opened(doc: CurrentDoc): string {
    const name = doc.id === null ? doc.name : nameInEditor(doc.name);
    this.doc = { id: doc.id, name };
    return name;
  }

  /** The library's name of the document the editor calls `name`; the same when it is not stored. */
  storedName(name: string): string {
    return this.own(name)?.name ?? name;
  }

  /** Stores a save from the editor; the name the editor is to give it from now on, or null when cancelled. */
  async save(name: string, bytes: Uint8Array, saveAs: boolean): Promise<string | null> {
    if (saveAs) return this.saveAs(name, bytes);
    const own = this.own(name);
    // Under its name in the library: renamed there meanwhile, or by a sync, it keeps the new one.
    const entry = own
      ? await this.vault.write(null, bytes, own.id)
      : await this.vault.write(this.freshName(name), bytes, this.gone(name));
    return this.opened(entry);
  }

  private async saveAs(name: string, bytes: Uint8Array): Promise<string | null> {
    const target = await this.prompts.askName(this.storedName(name));
    if (target === null) return null;
    for (;;) {
      const named = this.vault.list().filter((e) => e.name.toLowerCase() === target.toLowerCase());
      // A sync can bring a second document of the same name: the question names one, so only the one on screen is meant.
      const own = named.find((e) => e.id === this.own(name)?.id);
      const existing = own ?? (named.length === 1 ? named[0] : undefined);
      if (existing && !(await this.prompts.confirmReplace(existing.name))) return null;
      try {
        const entry = existing
          ? await this.vault.write(target, bytes, existing.id, {}, own ? undefined : existing)
          : await this.vault.write(this.vault.uniqueName(target), bytes, this.gone(name));
        return this.opened(entry);
      } catch (error) {
        // Changed by a sync since the question: what would be replaced is not what was agreed to.
        if (!(error instanceof ChangedDocError)) throw error;
      }
    }
  }

  /** The id of the current document when `name` is that document. */
  private ownId(name: string): string | undefined {
    const doc = this.doc;
    return doc && doc.name === name && !isUntitled(name) ? (doc.id ?? undefined) : undefined;
  }

  /** The current document when `name` is that document, still stored. */
  private own(name: string): DocEntry | undefined {
    const id = this.ownId(name);
    return id === undefined ? undefined : this.vault.entry(id);
  }

  /** The id of the current document when it was locked, and deleted by a sync: it comes back with its lock, never without. */
  private gone(name: string): string | undefined {
    const id = this.ownId(name);
    return id !== undefined && this.vault.isLockedGone(id) ? id : undefined;
  }

  /** A free vault name; never an untitled name, so the next new file cannot match it. */
  private freshName(name: string): string {
    const unique = this.vault.uniqueName(name);
    if (!isUntitled(unique)) return unique;
    const dot = unique.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [unique.slice(0, dot), unique.slice(dot)] : [unique, ''];
    for (let n = 2; ; n++) {
      const candidate = `${stem} (${n})${ext}`;
      if (this.vault.uniqueName(candidate) === candidate) return candidate;
    }
  }
}

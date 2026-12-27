// SPDX-License-Identifier: AGPL-3.0-only
// Whether the library is also kept on a storage of the user's own (sync.ts,
// localkeep). The page loads nothing else of it until that is set up, or asked
// for in Settings: without it, the page works as if it did not exist.
import { syncSwitch } from 'localkeep/switch';
import type { Vault } from './vault';

export const sync = syncSwitch('sealoffice', () => import('./sync'));

/** The page around the library: what is on screen when a sync reads the documents, or replaces them. */
export interface SyncPage {
  /** Saves the document in the editor; false when the library could not have its changes. Never rejects. */
  settle(): Promise<boolean>;
  /** The document in the editor, while it has changes that the library does not. */
  unsaved(): string | null;
  /** Document `id`, called `name` until then, was replaced in the library, or deleted from it. */
  replaced(id: string, name: string, change: 'details' | 'contents' | 'deleted'): Promise<void>;
  /** The documents of the library are not the same any more. */
  synced(): void;
}

let held: { vault: Vault; page: SyncPage } | null = null;

/** The library this page has open, null before that and on live.html. */
export const heldLibrary = (): { vault: Vault; page: SyncPage } | null => held;

/**
 * An open document is saved every 30 seconds: it is sent whole, and the storage keeps all that it was sent. So it goes
 * after a pause, which ends before the library locks by itself (10 minutes, lock.ts), or after that long without one.
 */
const PAUSE_MS = 5 * 60_000;
const WHILE_EDITED_MS = 10 * 60_000;
let due = 0;
let since = 0;

/** After a change in the library; `editing`: by a save of the document on screen, which more will follow. */
export function changed(editing = false): void {
  if (editing) {
    const now = Date.now();
    if (!due) since = now;
    window.clearTimeout(due);
    due = window.setTimeout(() => changed(), Math.max(0, Math.min(PAUSE_MS, since + WHILE_EDITED_MS - now)));
    return;
  }
  window.clearTimeout(due);
  due = 0;
  sync.changed();
}

/** The document on screen was left: what `changed` put off goes now. */
export function changedSoon(): void {
  if (due) changed();
}

/** The library is open: it syncs from now on, if that is set up, until the page is closed or locked, which reloads it. */
export function holdLibrary(vault: Vault, page: SyncPage): void {
  held = { vault, page };
  if (!sync.isSetUp()) return;
  // The protection was removed by an earlier version, which knows nothing of this: what is kept here is no longer sealed.
  const started = vault.isProtected ? sync.load().then(({ getKeep }) => getKeep()) : sync.forget();
  // What fails here is tried again after the next change, and said in Settings.
  started.catch((error: unknown) => console.warn('the sync did not start:', error));
}

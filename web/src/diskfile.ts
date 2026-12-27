// SPDX-License-Identifier: AGPL-3.0-only
// Vault documents linked to a .pqb file on disk (File System Access API:
// Chrome and Edge). Every vault save of a linked document rewrites the file,
// a pqbox sealed box to the vault key, so `pqbox open --key
// sealoffice-recovery-key.txt` opens it; a locked document's file is sealed to
// that document's own key. File handles are kept in IndexedDB; they are not secret.
import type { Vault } from './vault';

/** The part of a FileSystemFileHandle a link uses. */
export interface DiskHandle {
  readonly name: string;
  getFile(): Promise<Blob>;
  createWritable(): Promise<{ write(data: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void> }>;
  queryPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
}

/** Where handles are kept: document id → handle. */
export interface HandleStore {
  get(id: string): Promise<DiskHandle | undefined>;
  put(id: string, handle: DiskHandle): Promise<void>;
  delete(id: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** The vault operations a link needs. */
export interface LinkVault {
  recipientFor(id: string): string;
  decryptForVault(ct: Uint8Array): Uint8Array;
}

export interface LinkCrypto {
  encrypt_to(recipient: string, plain: Uint8Array): Uint8Array;
}

interface PickerWindow {
  showOpenFilePicker?(options: object): Promise<DiskHandle[]>;
  showSaveFilePicker?(options: object): Promise<DiskHandle>;
}

const ENCRYPTED_TYPES = [{ description: 'sealoffice encrypted file', accept: { 'application/octet-stream': ['.pqb'] } }];

/** Whether this browser can link files on disk. */
export function diskLinksSupported(): boolean {
  return typeof (globalThis as PickerWindow).showOpenFilePicker === 'function';
}

export class DiskLinks {
  private linked = new Set<string>();

  constructor(
    private readonly handles: HandleStore,
    private readonly vault: LinkVault,
    private readonly seal: LinkCrypto,
  ) {}

  /** Loads which documents are linked; call once before `isLinked`. */
  async load(): Promise<void> {
    this.linked = new Set(await this.handles.keys());
  }

  isLinked(id: string): boolean {
    return this.linked.has(id);
  }

  /** Links `id` to `handle` and writes `bytes` there right away. */
  async link(id: string, handle: DiskHandle, bytes: Uint8Array): Promise<void> {
    await this.handles.put(id, handle);
    this.linked.add(id);
    await this.write(id, bytes);
  }

  async unlink(id: string): Promise<void> {
    await this.handles.delete(id);
    this.linked.delete(id);
  }

  /** Rewrites the linked file of `id` with `bytes`; does nothing when `id` is not linked. */
  async write(id: string, bytes: Uint8Array): Promise<void> {
    await this.writeFile(id, () => this.seal.encrypt_to(this.vault.recipientFor(id), bytes));
  }

  /** `write` for a locked document whose key is not in memory: `ct` is what the library stores of it. */
  async writeSealed(id: string, ct: Uint8Array): Promise<void> {
    await this.writeFile(id, () => ct);
  }

  private async writeFile(id: string, seal: () => Uint8Array): Promise<void> {
    const handle = await this.handles.get(id);
    if (!handle) return;
    await ensureWritable(handle);
    const ct = seal();
    const writable = await handle.createWritable();
    await writable.write(new Uint8Array(ct));
    await writable.close();
  }

  /**
   * Rewrites the linked files of the library's documents for a new library key,
   * so that whoever has the old one (it was in the clear, or its passphrase
   * leaked) cannot open them.
   * Locked documents have their own key and are left as they are. Two documents
   * can be linked to one file: it ends with the one changed last. Resolves to
   * the names of the documents whose file could not be rewritten.
   */
  async rewriteAll(vault: Pick<Vault, 'list' | 'read'>): Promise<string[]> {
    const failed: string[] = [];
    for (const entry of vault.list().reverse()) {
      if (entry.lock || !this.isLinked(entry.id)) continue;
      try {
        await this.write(entry.id, await vault.read(entry.id));
      } catch (error) {
        console.error(`could not rewrite the linked file of ${entry.id}:`, error);
        failed.push(entry.name);
      }
    }
    return failed;
  }

  /** The encrypted bytes of a disk file. */
  async read(handle: DiskHandle): Promise<Uint8Array> {
    return new Uint8Array(await (await handle.getFile()).arrayBuffer());
  }

  /** Decrypts a disk file with the vault key; null when it was encrypted for something else. */
  tryVaultKey(ct: Uint8Array): Uint8Array | null {
    try {
      return this.vault.decryptForVault(ct);
    } catch (error) {
      // Not for this vault's key: the caller asks for a passphrase instead.
      console.info('not encrypted to the vault key:', error);
      return null;
    }
  }
}

/**
 * Keeps the linked file of one document up to date while versions of it keep
 * coming (a live session): one write at a time, and only the newest version of
 * those that came meanwhile.
 */
export class LinkedFile {
  private next: Uint8Array | null = null;
  private running: Promise<void> | null = null;
  private failing = false;

  /** `failed` hears of a file that could not be written: once, until it is written again. */
  constructor(
    private readonly links: Pick<DiskLinks, 'write'>,
    private readonly id: string,
    private readonly failed: (error: unknown) => void,
  ) {}

  write(bytes: Uint8Array): void {
    this.next = bytes;
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
  }

  /** Once the file has the last version, or could not be written; not for ever, the library has the document. */
  async settled(limitMs: number): Promise<void> {
    if (!this.running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs);
    });
    await Promise.race([this.running, late]);
    clearTimeout(timer);
  }

  private async run(): Promise<void> {
    while (this.next) {
      const bytes = this.next;
      this.next = null;
      try {
        await this.links.write(this.id, bytes);
        this.failing = false;
      } catch (error) {
        console.error('linked file:', error);
        if (!this.failing) this.failed(error);
        this.failing = true;
      }
    }
  }
}

/** Asks again for write access when the browser dropped it (after a reload, for one). */
async function ensureWritable(handle: DiskHandle): Promise<void> {
  if (!handle.queryPermission || !handle.requestPermission) return;
  if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') return;
  if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
    throw new Error(`no permission to write "${handle.name}"`);
  }
}

export async function pickEncryptedFile(): Promise<DiskHandle | null> {
  const picker = (globalThis as PickerWindow).showOpenFilePicker;
  if (!picker) throw new Error('this browser cannot link files on disk');
  try {
    const [handle] = await picker({ types: ENCRYPTED_TYPES, multiple: false });
    return handle ?? null;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null;
    throw error;
  }
}

export async function pickSaveTarget(suggestedName: string): Promise<DiskHandle | null> {
  const picker = (globalThis as PickerWindow).showSaveFilePicker;
  if (!picker) throw new Error('this browser cannot link files on disk');
  try {
    return await picker({ suggestedName, types: ENCRYPTED_TYPES });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null;
    throw error;
  }
}

/** Handles in IndexedDB database `sealoffice-links`. */
export class IdbHandleStore implements HandleStore {
  private db: Promise<IDBDatabase> | null = null;

  /** Forgets every link. */
  async clear(): Promise<void> {
    await this.request('readwrite', (s) => s.clear());
  }

  async get(id: string): Promise<DiskHandle | undefined> {
    const value: unknown = await this.request('readonly', (s) => s.get(id));
    return value === undefined ? undefined : (value as DiskHandle);
  }

  async put(id: string, handle: DiskHandle): Promise<void> {
    await this.request('readwrite', (s) => s.put(handle, id));
  }

  async delete(id: string): Promise<void> {
    await this.request('readwrite', (s) => s.delete(id));
  }

  async keys(): Promise<string[]> {
    const keys = await this.request('readonly', (s) => s.getAllKeys());
    return keys.map(String);
  }

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const req = indexedDB.open('sealoffice-links', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('links');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('cannot open the link store'));
    });
    return this.db;
  }

  private async request<T>(mode: IDBTransactionMode, make: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = make(db.transaction('links', mode).objectStore('links'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('link store request failed'));
    });
  }
}

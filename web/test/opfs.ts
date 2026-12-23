// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the browser's Origin Private File System, for OpfsStore: a
// file is created empty, and gets its bytes when its writable closes.

const quotaExceeded = (): DOMException => new DOMException('storage quota exceeded', 'QuotaExceededError');
const notFound = (): DOMException => new DOMException('no such entry', 'NotFoundError');

class FakeFile {
  readonly kind = 'file';
  data = new Uint8Array(0);

  constructor(private readonly fs: FakeOpfs) {}

  async getFile(): Promise<Blob> {
    return new Blob([this.data]);
  }

  async createWritable(): Promise<{ write(data: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void>; abort(): Promise<void> }> {
    if (this.fs.dead) throw new Error('crash');
    let pending = new Uint8Array(0);
    return {
      write: async (data) => {
        const { onFull } = this.fs;
        if (this.fs.writesLeft-- <= 0) {
          if (onFull === 'crash') this.fs.dead = true;
          throw onFull === 'crash' ? new Error('crash') : quotaExceeded();
        }
        pending = data.slice();
      },
      close: async () => {
        this.data = pending;
      },
      abort: async () => undefined,
    };
  }
}

class FakeDir {
  readonly kind = 'directory';
  readonly children = new Map<string, FakeDir | FakeFile>();

  constructor(private readonly fs: FakeOpfs) {}

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDir> {
    return this.child(name, options, () => new FakeDir(this.fs)) as FakeDir;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFile> {
    return this.child(name, options, () => new FakeFile(this.fs)) as FakeFile;
  }

  private child(name: string, options: { create?: boolean } | undefined, make: () => FakeDir | FakeFile): FakeDir | FakeFile {
    let found = this.children.get(name);
    if (!found) {
      if (!options?.create) throw notFound();
      if (this.fs.dead) throw new Error('crash');
      found = make();
      this.children.set(name, found);
    }
    return found;
  }

  async removeEntry(name: string): Promise<void> {
    if (this.fs.dead) throw new Error('crash');
    if (!this.children.delete(name)) throw notFound();
  }

  async *entries(): AsyncGenerator<[string, FakeDir | FakeFile]> {
    yield* [...this.children];
  }

  async *keys(): AsyncGenerator<string> {
    yield* [...this.children.keys()];
  }
}

export class FakeOpfs {
  /** Writes that still succeed; each one after that fails as `onFull` says. */
  writesLeft = Infinity;
  /** `crash`: the tab dies there, and nothing works until `restart`. */
  onFull: 'quota' | 'crash' = 'quota';
  dead = false;
  private readonly root = new FakeDir(this);

  /** Makes `navigator.storage` this file system. */
  install(): void {
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => this.root } });
  }

  restart(): void {
    this.dead = false;
    this.writesLeft = Infinity;
  }

  /** Every file, path → bytes. */
  files(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    const walk = (dir: FakeDir, prefix: string): void => {
      for (const [name, child] of dir.children) {
        if (child instanceof FakeDir) walk(child, `${prefix}${name}/`);
        else out.set(prefix + name, child.data);
      }
    };
    walk(this.root, '');
    return out;
  }
}

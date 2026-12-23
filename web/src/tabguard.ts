// SPDX-License-Identifier: AGPL-3.0-only
// One active tab per vault. The active tab holds a Web Lock for its whole
// life; another tab can ask it, over a BroadcastChannel, to save, lock and
// let go, then takes the lock itself. A tab that cannot save says no, and
// keeps the lock: its changes are nowhere else.

export const LOCK_NAME = 'sealoffice-vault';
export const CHANNEL_NAME = 'sealoffice';

/** The part of `navigator.locks` the guard uses. */
export interface LockManagerLike {
  request(name: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, callback: (lock: Lock | null) => Promise<void>): Promise<void>;
}

/** The part of a BroadcastChannel the guard uses. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

interface TakeoverMessage {
  type: 'takeover';
}

/** The active tab's answer when it could not save. */
interface RefusedMessage {
  type: 'refused';
}

function hasType(data: unknown, type: (TakeoverMessage | RefusedMessage)['type']): boolean {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === type;
}

export class TabGuard {
  private release: (() => void) | null = null;
  private onYield: (() => Promise<boolean | void>) | null = null;
  /** Another tab asked before this one could answer (it was still starting). */
  private asked = false;
  private yielding = false;
  /** Ends `takeOver`: the active tab keeps the library. */
  private refused: (() => void) | null = null;

  constructor(
    private readonly locks: LockManagerLike,
    private readonly channel: ChannelLike,
    /** Reports a yield handler failure; the lock is handed over regardless. */
    private readonly report: (error: unknown) => void = (error) => console.error('saving before handing over failed:', error),
  ) {
    channel.onmessage = (event) => {
      if (hasType(event.data, 'takeover') && this.release) this.yieldToOther();
      if (hasType(event.data, 'refused')) this.refused?.();
    };
  }

  get active(): boolean {
    return this.release !== null;
  }

  /**
   * Runs before this tab gives the lock away: save, then lock the vault. Until it is set the lock is
   * kept: given up without it, this tab would go on starting and write beside the other one.
   * A handler that resolves to false keeps the lock, and the tab that asked is told.
   */
  setYieldHandler(handler: () => Promise<boolean | void>): void {
    this.onYield = handler;
    if (this.asked && this.release) this.yieldToOther();
  }

  /** Takes the lock if no other tab has it; true when this tab is now the active one. */
  async acquire(): Promise<boolean> {
    const granted = await this.hold(true);
    return granted;
  }

  /** Gives the lock up for good and stops answering other tabs (a page done with the library). */
  letGo(): void {
    this.channel.onmessage = null;
    this.release?.();
  }

  /** Asks the active tab to let go, then waits for the lock; rejects when that tab could not save its document. */
  async takeOver(): Promise<void> {
    const request = new AbortController();
    const refusal = new Promise<never>((_, reject) => {
      this.refused = () => {
        reject(new Error('The other tab has changes it could not save, so it keeps the library. Go to that tab: it says why.'));
        // Left in the queue, the request would take the library later, unseen.
        request.abort();
      };
    });
    const waiting = this.hold(false, request.signal);
    this.channel.postMessage({ type: 'takeover' } satisfies TakeoverMessage);
    try {
      await Promise.race([waiting, refusal]);
    } finally {
      this.refused = null;
    }
  }

  /** Requests the lock; resolves once it is held (or, with `ifAvailable`, refused). */
  private hold(ifAvailable: boolean, signal?: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((granted, failed) => {
      this.locks.request(LOCK_NAME, ifAvailable ? { ifAvailable: true } : signal ? { signal } : {}, (lock) => {
        if (!lock || signal?.aborted) {
          granted(false);
          return Promise.resolve();
        }
        return new Promise<void>((released) => {
          this.release = () => {
            this.release = null;
            released();
          };
          granted(true);
        });
      }).catch(failed);
    });
  }

  private yieldToOther(): void {
    const save = this.onYield;
    this.asked = !save;
    if (!save || this.yielding) return;
    this.yielding = true;
    save().catch(this.report).then((kept) => {
      this.yielding = false;
      if (kept === false) this.channel.postMessage({ type: 'refused' } satisfies RefusedMessage);
      else this.release?.();
    });
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
// How live peers reach each other: Trystero over pinned Nostr relays for
// signalling, then WebRTC data channels. live.html's CSP connect-src lists
// exactly RELAYS; index.html allows no network at all.

/** The Nostr relays used for signalling. Keep live.html's CSP connect-src in sync. */
export const RELAYS = [
  'wss://nos.lol',
  'wss://nostr.mom',
  'wss://purplerelay.com',
  'wss://relay.sigit.io',
  'wss://schnorr.me',
];

export const APP_ID = 'sealoffice';

/** A room: broadcast or targeted bytes between peers. */
export interface Transport {
  readonly selfId: string;
  send(data: Uint8Array, target?: string): Promise<void>;
  onMessage(handler: (data: Uint8Array, peer: string) => void): void;
  onPeerJoin(handler: (peer: string) => void): void;
  onPeerLeave(handler: (peer: string) => void): void;
  leave(): Promise<void>;
}

/** Joins `room` through Trystero's Nostr strategy; `password` also encrypts the signalling. */
export async function joinTrystero(room: string, password: string): Promise<Transport> {
  // Loaded only on live.html: the main page never contains or runs network code paths.
  // The `trystero` package is the Nostr strategy.
  const { joinRoom } = await import('trystero');
  const joined = joinRoom({
    appId: APP_ID,
    password,
    // A throwaway identity per session: nothing is persisted that would link a user across sessions.
    identity: 'none',
    relayConfig: { urls: RELAYS, redundancy: RELAYS.length },
  }, room);
  const action = joined.makeAction<Uint8Array>('msg');
  // Peers are told apart by tab (peerId), as the session's host and pen holder are.
  const { peerId: selfId } = await joined.getSelf();
  return {
    selfId,
    send: async (data, target) => {
      try {
        await action.send(data, target === undefined ? undefined : { target });
      } catch (error) {
        // A peer that just left cannot be reached: drop the message (the session
        // learns of the departure through onPeerLeave), as broadcasts to nobody are.
        if (target !== undefined && (error as { kind?: unknown } | null)?.kind === 'disconnected') {
          console.warn(`live: peer ${target} is not connected; message dropped`);
          return;
        }
        throw error;
      }
    },
    onMessage: (handler) => {
      action.onMessage((data, context) => {
        handler(data instanceof Uint8Array ? data : new Uint8Array(data), context.peerId);
      });
    },
    onPeerJoin: (handler) => {
      // replay: peers that connected before this listener are reported too.
      joined.onPeerJoin(({ peerId }) => handler(peerId), { replay: true });
    },
    onPeerLeave: (handler) => {
      joined.onPeerLeave(({ peerId }) => handler(peerId));
    },
    leave: () => joined.leave(),
  };
}

/** Peers in one process, for tests: delivery is asynchronous, like the network. */
export class MemoryHub {
  private readonly peers = new Map<string, {
    message: (data: Uint8Array, peer: string) => void;
    join: (peer: string) => void;
    leave: (peer: string) => void;
  }>();

  private count = 0;
  /** Pairs of peers with no link between them, as `a b`. */
  private readonly cuts = new Set<string>();

  /** No messages between `a` and `b` from now on (a mesh with a missing link). */
  cut(a: string, b: string): void {
    this.cuts.add(`${a} ${b}`).add(`${b} ${a}`);
  }

  join(): Transport {
    const selfId = `peer-${++this.count}`;
    const entry = { message: (_d: Uint8Array, _p: string) => undefined as void, join: (_p: string) => undefined as void, leave: (_p: string) => undefined as void };
    const others = [...this.peers.keys()];
    this.peers.set(selfId, entry);
    // Both sides learn of each other, as with a real room.
    queueMicrotask(() => {
      for (const other of others) {
        this.peers.get(other)?.join(selfId);
        entry.join(other);
      }
    });
    return {
      selfId,
      send: async (data, target) => {
        for (const [id, peer] of this.peers) {
          if (id === selfId || (target !== undefined && id !== target) || this.cuts.has(`${selfId} ${id}`)) continue;
          const copy = data.slice();
          setTimeout(() => peer.message(copy, selfId), 0);
        }
      },
      onMessage: (handler) => {
        entry.message = handler;
      },
      onPeerJoin: (handler) => {
        entry.join = handler;
      },
      onPeerLeave: (handler) => {
        entry.leave = handler;
      },
      leave: async () => {
        this.peers.delete(selfId);
        for (const peer of this.peers.values()) peer.leave(selfId);
      },
    };
  }
}

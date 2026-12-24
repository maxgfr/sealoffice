// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from 'bun:test';
import { importSessionKey, newSessionSecrets, openMessage, sealMessage, type SessionKey, SnapshotOrder } from '../src/live/protocol';
import { type LiveEditor, LiveSession, type SessionEvents } from '../src/live/session';
import { MemoryHub, RELAYS } from '../src/live/transport';
import { editsText, keyGoesToEditor, parseLiveLink } from '../src/live/ui';
import { crypto as seal } from './seal';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const IDLE_MS = 1000;
/** A user who typed long ago, or just now. */
const paused = (): number => Date.now() - 60_000;
const typing = (): number => Date.now();
/** A fresh session key, as a new session link carries it. */
const newKey = (): SessionKey => importSessionKey(newSessionSecrets(seal).key, seal);

class FakeEditor implements LiveEditor {
  dirty = false;
  opened: string[] = [];
  is_dirty(): boolean {
    return this.dirty;
  }
  open_bytes(name: string, data: Uint8Array): void {
    this.opened.push(`${name}:${text(data)}`);
  }
}

async function pair(events: {
  host?: SessionEvents;
  guest?: SessionEvents;
  guestRelease?: (guest: () => LiveSession) => () => Promise<void>;
  releaseTimeoutMs?: number;
  /** When each one's user last typed; both take the pen by typing after 1 s of pause. */
  hostTyped?: () => number;
  guestTyped?: () => number;
} = {}): Promise<{
  hub: MemoryHub; key: SessionKey; host: LiveSession; guest: LiveSession; guestEditor: FakeEditor;
}> {
  const hub = new MemoryHub();
  const key = newKey();
  const host = new LiveSession(hub.join(), key, {
    host: true, name: 'Host', events: events.host, ...(events.releaseTimeoutMs === undefined ? {} : { releaseTimeoutMs: events.releaseTimeoutMs }),
    ...(events.hostTyped ? { idleMs: IDLE_MS, lastInput: events.hostTyped } : {}),
  });
  host.setInitial({ name: 'a.docx', bytes: bytes('v1') });
  const release = events.guestRelease?.(() => guest);
  const guest: LiveSession = new LiveSession(hub.join(), key, {
    host: false, name: 'Guest', events: events.guest, ...(release ? { beforeRelease: release } : {}),
    ...(events.guestTyped ? { idleMs: IDLE_MS, lastInput: events.guestTyped } : {}),
  });
  const guestEditor = new FakeEditor();
  guest.attachEditor(guestEditor);
  await settle();
  return { hub, key, host, guest, guestEditor };
}

describe('live protocol', () => {
  test('messages round trip, bytes included', async () => {
    const key = newKey();
    const sealed = await sealMessage(key, { type: 'snapshot', seq: 3, name: 'a.docx', bytes: bytes('doc') });
    expect(text(sealed)).not.toContain('a.docx');
    const opened = await openMessage(key, sealed);
    expect(opened).toEqual({ type: 'snapshot', seq: 3, name: 'a.docx', bytes: bytes('doc') });
    // A pqbox XChaCha20-Poly1305 object: header, then a fresh 24-byte nonce.
    expect([...sealed.slice(0, 6)]).toEqual([0x50, 0x51, 0x42, 0x02, 0x31, 0x01]);
    const again = await sealMessage(key, { type: 'hello', name: 'x' });
    expect(again.slice(6, 30)).not.toEqual(sealed.slice(6, 30));
  });

  test('tampered or foreign-key messages are rejected', async () => {
    const key = newKey();
    const other = newKey();
    const sealed = await sealMessage(key, { type: 'hello', name: 'x' });
    const tampered = sealed.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    await expect(openMessage(key, tampered)).rejects.toThrow('live message rejected');
    await expect(openMessage(other, sealed)).rejects.toThrow('live message rejected');
    await expect(openMessage(key, sealed.slice(0, 20))).rejects.toThrow('live message rejected');
    // Every byte is authenticated: header, nonce, ciphertext and tag.
    for (let i = 0; i < sealed.length; i++) {
      const flipped = sealed.slice();
      flipped[i] = (flipped[i] ?? 0) ^ 1;
      await expect(openMessage(key, flipped)).rejects.toThrow('live message rejected');
    }
    // Another protocol's ciphertext under the same key is refused (associated data).
    const raw = seal.generate_key();
    const foreign = seal.encrypt_with_key(raw, bytes('{"type":"hello","name":"x"}'), bytes('other'));
    await expect(openMessage(importSessionKey(Buffer.from(raw).toString('base64url'), seal), foreign)).rejects.toThrow('live message rejected');
    expect(() => importSessionKey('c2hvcnQ', seal)).toThrow('damaged');
  });

  test('auto requests, conditional releases and busy answers round trip; bad ones are refused', async () => {
    const key = newKey();
    for (const m of [
      { type: 'pen-request', name: 'G', auto: true },
      { type: 'pen-release', ifIdleMs: 5000 },
      { type: 'pen-release' },
      { type: 'pen-busy', holder: 'peer' },
    ] as const) {
      expect(await openMessage(key, await sealMessage(key, m))).toEqual(m);
    }
    for (const bad of [{ type: 'pen-request', name: 'G', auto: 'yes' }, { type: 'pen-release', ifIdleMs: -1 }, { type: 'pen-busy' }]) {
      await expect(openMessage(key, await sealMessage(key, bad as never))).rejects.toThrow('malformed');
    }
  });

  test('snapshot order only moves forward', () => {
    const order = new SnapshotOrder();
    expect(order.accept(2)).toBe(true);
    expect(order.accept(2)).toBe(false);
    expect(order.accept(1)).toBe(false);
    expect(order.next()).toBe(3);
  });

  test('relays are pinned wss URLs, matching live.html CSP exactly', async () => {
    for (const relay of RELAYS) expect(relay).toMatch(/^wss:\/\/[a-z0-9.-]+$/);
    const html = await Bun.file(new URL('../live.html', import.meta.url)).text();
    const csp = /content="([^"]*connect-src[^"]*)"/.exec(html)?.[1] ?? '';
    const connect = /connect-src ([^;]*)/.exec(csp)?.[1]?.trim().split(/\s+/) ?? [];
    expect(connect).toEqual(["'self'", ...RELAYS]);
    const index = await Bun.file(new URL('../index.html', import.meta.url)).text();
    expect(index).toContain("connect-src 'self';");
  });
});

describe('live link', () => {
  test('the host document comes from the link, else from what this tab remembers for the room', () => {
    expect(parseLiveLink('#r=room&k=key&h=doc')).toEqual({ room: 'room', key: 'key', hostDoc: 'doc' });
    expect(parseLiveLink('#r=room&k=key')).toEqual({ room: 'room', key: 'key', hostDoc: null });
    const remembered = (room: string): string | null => (room === 'room' ? 'kept' : null);
    expect(parseLiveLink('#r=room&k=key', remembered)?.hostDoc).toBe('kept');
    expect(parseLiveLink('#r=other&k=key', remembered)?.hostDoc).toBeNull();
    expect(parseLiveLink('#r=room')).toBeNull();
  });
});

describe('input shield', () => {
  test('only keys that change the text ask for the pen', () => {
    const key = (k: string, mods: { metaKey?: boolean; ctrlKey?: boolean } = {}) => ({ key: k, metaKey: false, ctrlKey: false, ...mods });
    for (const k of ['a', 'Z', ' ', 'é', 'Enter', 'Backspace', 'Delete', 'Tab', 'Process']) expect(editsText(key(k))).toBe(true);
    for (const k of ['ArrowLeft', 'Shift', 'Escape', 'PageDown', 'F5']) expect(editsText(key(k))).toBe(false);
    expect(editsText(key('c', { metaKey: true }))).toBe(false);
    expect(editsText(key('v', { ctrlKey: true }))).toBe(false);
  });

  /** An element inside the containers matching `inside` (comma lists like Element.closest). */
  const element = (inside: string[]): { closest(selectors: string): unknown } => ({
    closest: (selectors) => (selectors.split(',').map((x) => x.trim()).some((x) => inside.includes(x)) ? {} : null),
  });

  test('keys for the editor are blocked; the app\'s own UI still gets them', () => {
    expect(keyGoesToEditor(null)).toBe(true);
    expect(keyGoesToEditor(element([]))).toBe(true);
    expect(keyGoesToEditor(element(['.overlay']))).toBe(false);
    expect(keyGoesToEditor(element(['dialog']))).toBe(false);
    expect(keyGoesToEditor(element(['.live-bar']))).toBe(false);
  });
});

describe('live session', () => {
  test('a host that rejoins as a new instance is followed again', async () => {
    const { hub, key, host, guest, guestEditor } = await pair();
    for (let n = 2; n <= 5; n++) await host.publish({ name: 'a.docx', bytes: bytes(`v${n}`) });
    await settle();
    expect(guestEditor.opened.at(-1)).toBe('a.docx:v5');
    await host.leave();
    await settle();
    // A reload: same room and key, a new peer whose seq restarts.
    const again = new LiveSession(hub.join(), key, { host: true, name: 'Host' });
    again.setInitial({ name: 'a.docx', bytes: bytes('r1') });
    await settle();
    expect(guest.pen).toBe(again.selfId);
    expect(guestEditor.opened.at(-1)).toBe('a.docx:r1');
    await again.publish({ name: 'a.docx', bytes: bytes('r2') });
    await settle();
    expect(guestEditor.opened.at(-1)).toBe('a.docx:r2');
  });

  test('a new guest gets the host document and who holds the pen', async () => {
    const pens: string[] = [];
    const { host, guest, guestEditor } = await pair({ guest: { pen: (holder) => pens.push(holder) } });
    expect(guestEditor.opened).toEqual(['a.docx:v1']);
    expect(guest.pen).toBe(host.selfId);
    expect(guest.holdsPen).toBe(false);
    expect(pens).toEqual([host.selfId]);
  });

  test('snapshots from the pen holder reach the others; stale ones are ignored', async () => {
    const stored: string[] = [];
    const { hub, key, host, guest, guestEditor } = await pair({ host: { snapshot: (s) => stored.push(text(s.bytes)) } });
    await host.publish({ name: 'a.docx', bytes: bytes('v2') });
    await settle();
    expect(guestEditor.opened.at(-1)).toBe('a.docx:v2');
    await expect(guest.publish({ name: 'a.docx', bytes: bytes('nope') })).rejects.toThrow('only the peer holding the pen');
    // A replayed older snapshot changes nothing.
    const replayer = hub.join();
    await settle();
    await replayer.send(await sealMessage(key, { type: 'snapshot', seq: 1, name: 'a.docx', bytes: bytes('old') }));
    await settle();
    expect(guestEditor.opened.at(-1)).toBe('a.docx:v2');
    expect(stored).toEqual([]);
  });

  test('pen request and grant; the new holder publishes to the host', async () => {
    const requests: string[] = [];
    const stored: string[] = [];
    const { host, guest } = await pair({
      host: { penRequest: (peer, name) => requests.push(`${peer}:${name}`), snapshot: (s) => stored.push(text(s.bytes)) },
    });
    await guest.requestPen();
    await settle();
    expect(requests).toEqual([`${guest.selfId}:Guest`]);
    await host.grantPen(guest.selfId);
    await settle();
    expect(guest.holdsPen).toBe(true);
    expect(host.holdsPen).toBe(false);
    await guest.publish({ name: 'a.docx', bytes: bytes('by guest') });
    await settle();
    expect(stored).toEqual(['by guest']);
    await expect(guest.grantPen(host.selfId)).rejects.toThrow('only the host');
  });

  test('only the pen holder\'s snapshots are accepted', async () => {
    const stored: string[] = [];
    const { hub, key, guestEditor } = await pair({ host: { snapshot: (s) => stored.push(text(s.bytes)) } });
    // A peer with the key but without the pen sends a newer snapshot: dropped by everyone.
    const intruder = hub.join();
    await settle();
    await intruder.send(await sealMessage(key, { type: 'snapshot', seq: 99, name: 'a.docx', bytes: bytes('not the holder') }));
    await settle();
    expect(guestEditor.opened).toEqual(['a.docx:v1']);
    expect(stored).toEqual([]);
  });

  test('the holder sends its last changes before the pen moves', async () => {
    const log: string[] = [];
    const { host, guest } = await pair({
      host: {
        snapshot: (s) => log.push(`host got ${text(s.bytes)}`),
        pen: (holder) => log.push(`host pen ${holder === host.selfId ? 'host' : 'guest'}`),
      },
      guestRelease: (self) => async () => {
        log.push('guest flushes');
        await self().publish({ name: 'a.docx', bytes: bytes('unsaved edits') });
      },
    });
    await host.grantPen(guest.selfId);
    await settle();
    expect(guest.holdsPen).toBe(true);
    log.length = 0;
    await host.grantPen(host.selfId);
    expect(log).toEqual(['guest flushes', 'host got unsaved edits', 'host pen host']);
    expect(host.latest && text(host.latest.bytes)).toBe('unsaved edits');
    await settle();
    expect(guest.holdsPen).toBe(false);
  });

  test('leaving with the pen sends the last changes first; when they cannot go, it stays', async () => {
    const stored: string[] = [];
    const { hub, key, host } = await pair({ host: { snapshot: (s) => stored.push(text(s.bytes)) } });
    let refused = true;
    const other: LiveSession = new LiveSession(hub.join(), key, {
      host: false, name: 'Other',
      beforeLeave: async () => {
        if (refused) throw new Error('storage is full');
        await other.publish({ name: 'a.docx', bytes: bytes('typed just before Leave') });
      },
    });
    await settle();
    await host.grantPen(other.selfId);
    await settle();
    await expect(other.leave()).rejects.toThrow('storage is full');
    await host.publish({ name: 'a.docx', bytes: bytes('x') }).catch(() => undefined); // the pen has not moved
    expect(other.holdsPen).toBe(true);
    refused = false;
    await other.leave();
    await settle();
    expect(stored).toEqual(['typed just before Leave']);
  });

  test('a guest who edited after the host left is told, on leaving, that nobody has those changes', async () => {
    const { host, guest } = await pair();
    await host.grantPen(guest.selfId);
    await settle();
    await guest.publish({ name: 'a.docx', bytes: bytes('with the host') });
    await host.leave();
    await settle();
    await guest.publish({ name: 'a.docx', bytes: bytes('alone') });
    await expect(guest.leave()).rejects.toThrow('the host left');
    // Kept in the guest's own library: nothing to say any more.
    guest.stored(guest.latest);
    await guest.leave();
  });

  test('a guest whose changes the host has leaves without a question', async () => {
    const { host, guest } = await pair();
    await host.grantPen(guest.selfId);
    await settle();
    await guest.publish({ name: 'a.docx', bytes: bytes('with the host') });
    await settle();
    await host.leave();
    await settle();
    await guest.leave();
  });

  test('a holder that does not answer loses the pen after the timeout', async () => {
    const { host, guest } = await pair({
      releaseTimeoutMs: 30,
      guestRelease: () => () => new Promise<void>(() => undefined),
    });
    await host.grantPen(guest.selfId);
    await settle();
    const started = Date.now();
    await host.grantPen(host.selfId);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(host.holdsPen).toBe(true);
  });

  test('typing takes the pen from a host that has paused, without asking it', async () => {
    const requests: string[] = [];
    const { host, guest } = await pair({ host: { penRequest: (peer) => requests.push(peer) }, hostTyped: paused, guestTyped: paused });
    await guest.requestPen(true);
    await settle();
    expect(guest.holdsPen).toBe(true);
    expect(host.holdsPen).toBe(false);
    expect(requests).toEqual([]);
  });

  test('typing does not take the pen from a host that is typing: the guest hears it is busy', async () => {
    const busy: string[] = [];
    const { host, guest } = await pair({ guest: { penBusy: (holder) => busy.push(holder) }, hostTyped: typing, guestTyped: paused });
    await guest.requestPen(true);
    await settle();
    expect(host.holdsPen).toBe(true);
    expect(guest.holdsPen).toBe(false);
    expect(busy).toEqual([host.selfId]);
  });

  test('the host takes the pen back by typing once the guest has paused; the guest\'s last edits go out first', async () => {
    const log: string[] = [];
    const { host, guest } = await pair({
      host: { snapshot: (s) => log.push(`host got ${text(s.bytes)}`) },
      guestRelease: (self) => async () => {
        await self().publish({ name: 'a.docx', bytes: bytes('guest edits') });
      },
      hostTyped: paused,
      guestTyped: paused,
    });
    await host.grantPen(guest.selfId);
    await settle();
    await host.requestPen(true);
    await settle();
    expect(host.holdsPen).toBe(true);
    expect(guest.holdsPen).toBe(false);
    expect(log).toEqual(['host got guest edits']);
  });

  test('a guest that is typing keeps the pen when the host types', async () => {
    const busy: string[] = [];
    const { host, guest } = await pair({ host: { penBusy: (holder) => busy.push(holder) }, hostTyped: paused, guestTyped: typing });
    await host.grantPen(guest.selfId);
    await settle();
    await host.requestPen(true);
    await settle();
    expect(guest.holdsPen).toBe(true);
    expect(host.holdsPen).toBe(false);
    expect(busy).toEqual([guest.selfId]);
  });

  test('without an idle time, typing never moves the pen', async () => {
    const { host, guest } = await pair();
    await guest.requestPen(true);
    await settle();
    expect(host.holdsPen).toBe(true);
  });

  test('a holder that missed snapshots gets the latest with the pen, and its saves are kept', async () => {
    const stored: string[] = [];
    const { hub, key, host, guest: a } = await pair({ host: { snapshot: (s) => stored.push(text(s.bytes)) } });
    const b = new LiveSession(hub.join(), key, { host: false, name: 'B' });
    const bEditor = new FakeEditor();
    b.attachEditor(bEditor);
    await settle();
    // A and B have no direct link: B never sees A's saves.
    hub.cut(a.selfId, b.selfId);
    await host.grantPen(a.selfId);
    await settle();
    await a.publish({ name: 'a.docx', bytes: bytes('by A') });
    await settle();
    expect(bEditor.opened.at(-1)).toBe('a.docx:v1');
    await host.grantPen(b.selfId);
    await settle();
    expect(b.holdsPen).toBe(true);
    expect(bEditor.opened.at(-1)).toBe('a.docx:by A');
    await b.publish({ name: 'a.docx', bytes: bytes('by A, then B') });
    await settle();
    expect(stored).toEqual(['by A', 'by A, then B']);
  });

  test('a snapshot is held back while the editor has local changes', async () => {
    const { host, guest, guestEditor } = await pair();
    guestEditor.dirty = true;
    await host.publish({ name: 'a.docx', bytes: bytes('v2') });
    await settle();
    expect(guestEditor.opened).toEqual(['a.docx:v1']);
    expect(guest.pending && text(guest.pending.bytes)).toBe('v2');
    guest.loadPending();
    expect(guestEditor.opened.at(-1)).toBe('a.docx:v2');
    expect(guest.pending).toBeNull();
  });

  test('foreign messages are dropped and reported', async () => {
    const rejected: unknown[] = [];
    const hub = new MemoryHub();
    const key = newKey();
    const intruderKey = newKey();
    const guest = new LiveSession(hub.join(), key, { host: false, name: 'G', events: { rejected: (e) => rejected.push(e) } });
    const editor = new FakeEditor();
    guest.attachEditor(editor);
    const intruder = new LiveSession(hub.join(), intruderKey, { host: true, name: 'X' });
    intruder.setInitial({ name: 'evil.docx', bytes: bytes('evil') });
    await settle();
    expect(editor.opened).toEqual([]);
    expect(rejected.length).toBeGreaterThan(0);
  });
});

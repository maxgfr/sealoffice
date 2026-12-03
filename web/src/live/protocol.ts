// SPDX-License-Identifier: AGPL-3.0-only
// Live session messages. Every message is JSON, encrypted with pqbox's AEAD
// (XChaCha20-Poly1305, fresh random 192-bit nonce each time) under the 256-bit
// session key from the link, on top of the transport's own encryption. Pure: no
// DOM, no network.
import type { SealCrypto } from '../crypto';
import { base64url, fromBase64url } from '../vault';

export type LiveMessage =
  | { type: 'hello'; name: string }
  | { type: 'snapshot'; seq: number; name: string; bytes: Uint8Array }
  /** To the host; `auto` when the peer started typing (the pen then moves without asking, once the holder has paused). */
  | { type: 'pen-request'; name: string; auto?: boolean }
  | { type: 'pen-grant'; peer: string }
  /**
   * Host → holder: save and broadcast your last changes, the pen is about to move.
   * With `ifIdleMs`, only if you have not typed for that long; else answer 'pen-busy'.
   */
  | { type: 'pen-release'; ifIdleMs?: number }
  /** Holder → host: done; `seq` is the last snapshot sent. */
  | { type: 'pen-released'; seq: number }
  /** The pen stays with `holder`, who is typing: holder → host, then host → the peer that asked. */
  | { type: 'pen-busy'; holder: string }
  | { type: 'presence'; host: string; pen: string; seq: number };

/** Associated data of every live message: binds it to this protocol. */
const AAD = new TextEncoder().encode('sealoffice/v1/live');

/** The session key: encrypts and decrypts messages; the raw key stays in this closure. */
export interface SessionKey {
  encrypt(plain: Uint8Array): Uint8Array;
  decrypt(ct: Uint8Array): Uint8Array;
}

/** A fresh 128-bit room id and 256-bit key (pqbox), base64url, for a new session link. */
export function newSessionSecrets(seal: Pick<SealCrypto, 'generate_key'>): { room: string; key: string } {
  return {
    room: base64url(crypto.getRandomValues(new Uint8Array(16))),
    key: base64url(seal.generate_key()),
  };
}

export function importSessionKey(key: string, seal: Pick<SealCrypto, 'encrypt_with_key' | 'decrypt_with_key'>): SessionKey {
  let raw: Uint8Array;
  try {
    raw = fromBase64url(key);
  } catch {
    throw new Error('the session key in this link is damaged');
  }
  if (raw.length !== 32) throw new Error('the session key in this link is damaged');
  return {
    encrypt: (plain) => seal.encrypt_with_key(raw, plain, AAD),
    decrypt: (ct) => seal.decrypt_with_key(raw, ct, AAD),
  };
}

export async function sealMessage(key: SessionKey, message: LiveMessage): Promise<Uint8Array> {
  const json = JSON.stringify(message, (_k, value: unknown) => (value instanceof Uint8Array ? { $b: base64url(value) } : value));
  return key.encrypt(new TextEncoder().encode(json));
}

/** Decrypts and checks a message; throws when it was altered, made with another key, or malformed. */
export async function openMessage(key: SessionKey, data: Uint8Array): Promise<LiveMessage> {
  let plain: Uint8Array;
  try {
    plain = key.decrypt(data);
  } catch (error) {
    throw new Error(`live message rejected: it was altered or made with another key (${String(error)})`);
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plain), (_k, value: unknown) =>
    typeof value === 'object' && value !== null && typeof (value as { $b?: unknown }).$b === 'string'
      ? fromBase64url((value as { $b: string }).$b)
      : value);
  if (!isLiveMessage(parsed)) throw new Error('live message malformed');
  return parsed;
}

function isLiveMessage(m: unknown): m is LiveMessage {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  switch (r.type) {
    case 'hello':
      return typeof r.name === 'string';
    case 'pen-request':
      return typeof r.name === 'string' && (r.auto === undefined || typeof r.auto === 'boolean');
    case 'snapshot':
      return typeof r.seq === 'number' && Number.isInteger(r.seq) && typeof r.name === 'string' && r.bytes instanceof Uint8Array;
    case 'pen-grant':
      return typeof r.peer === 'string';
    case 'pen-release':
      return r.ifIdleMs === undefined || (typeof r.ifIdleMs === 'number' && Number.isFinite(r.ifIdleMs) && r.ifIdleMs >= 0);
    case 'pen-busy':
      return typeof r.holder === 'string';
    case 'pen-released':
      return typeof r.seq === 'number';
    case 'presence':
      return typeof r.host === 'string' && typeof r.pen === 'string' && typeof r.seq === 'number';
    default:
      return false;
  }
}

/** Accepts only snapshots newer than the last one accepted. */
export class SnapshotOrder {
  private last = 0;

  get seq(): number {
    return this.last;
  }

  /** True (and remembered) when `seq` is newer than everything before. */
  accept(seq: number): boolean {
    if (seq <= this.last) return false;
    this.last = seq;
    return true;
  }

  /** Forgets every seq: a new sender instance numbers from 1 again. */
  reset(): void {
    this.last = 0;
  }

  /** The seq for a snapshot this peer sends. */
  next(): number {
    this.last += 1;
    return this.last;
  }
}

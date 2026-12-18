export interface DirectoryEntry {
  handle: string;
  signPub: string;
  encPub: string;
}

export const HANDLE_RE = /^[a-z0-9_-]{2,32}$/;

/** Accepted clock skew between sender and receiver. Replay defense is the seq check, not this. */
export const FRESHNESS_MS = 10 * 60 * 1000;

export const SEEN_IDS_LIMIT = 5000;

export type Kind = 'contact-request' | 'contact-accept' | 'contact-cancel' | 'contact-confirm' | 'order' | 'reply';

/** Handshake messages carry public keys only, so they are signed but not encrypted. A cancel carries nothing. */
export const PLAINTEXT_KINDS: readonly Kind[] = ['contact-request', 'contact-accept', 'contact-cancel'];

export interface Envelope {
  v: 1;
  id: string;
  from: string;
  to: string;
  /** Per directed pair (from -> to), strictly increasing. The receiver rejects anything not greater than the last seen. */
  seq: number;
  ts: number;
  kind: Kind;
  /** Base64 AEAD nonce, empty for plaintext kinds. */
  nonce: string;
  /** Base64: AEAD ciphertext for encrypted kinds, JSON payload for plaintext kinds. */
  body: string;
  /** Base64 Ed25519 signature by `from` over the canonical envelope without `sig`. */
  sig: string;
}

export type UnsignedEnvelope = Omit<Envelope, 'sig'>;

/** Header fields bound into the AEAD as associated data, so a ciphertext cannot be moved to another message. Used by both sender and receiver. */
export function aadFields(e: Pick<Envelope, 'v' | 'id' | 'from' | 'to' | 'seq' | 'ts' | 'kind'>) {
  return { v: e.v, id: e.id, from: e.from, to: e.to, seq: e.seq, ts: e.ts, kind: e.kind };
}

export const ORDER_TEMPLATES: Record<
  string,
  { version: number; title: string; fields: { name: string; required: boolean; hint: string }[] }
> = {
  'verify-frontend': {
    version: 1,
    title: 'Verify something in the frontend',
    fields: [
      { name: 'repo', required: true, hint: 'Repository or app name' },
      { name: 'branch', required: true, hint: 'Branch or commit to test against' },
      { name: 'steps', required: true, hint: 'Steps to reproduce or verify' },
      { name: 'expected', required: true, hint: 'What should happen' },
    ],
  },
};

export const REPLY_CHOICES = ['accept', 'hold', 'decline', 'needs-info', 'done', 'other'] as const;
export type ReplyChoice = (typeof REPLY_CHOICES)[number];

export function authString(handle: string, nonce: string): string {
  return `claudetunnel-auth|${handle}|${nonce}`;
}

export type ClientMsg =
  | { type: 'auth'; sig: string }
  | { type: 'send'; envelope: Envelope }
  | { type: 'ack'; ids: string[] };

export type ServerMsg =
  | { type: 'challenge'; nonce: string }
  | { type: 'ready' }
  | { type: 'deliver'; envelope: Envelope }
  | { type: 'error'; message: string };

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';

export interface Identity {
  signPriv: string; // PKCS#8 PEM, Ed25519
  signPub: string; // base64 SPKI DER, Ed25519
  encPriv: string; // PKCS#8 PEM, X25519
  encPub: string; // base64 SPKI DER, X25519
}

export interface PublicIdentity {
  signPub: string;
  encPub: string;
}

export function newIdentity(): Identity {
  const sig = generateKeyPairSync('ed25519');
  const enc = generateKeyPairSync('x25519');
  return {
    signPriv: sig.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    signPub: sig.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    encPriv: enc.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    encPub: enc.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}

export function publicOf(id: Identity | PublicIdentity): PublicIdentity {
  return { signPub: id.signPub, encPub: id.encPub };
}

function importPublic(b64: string) {
  return createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
}

/** Deterministic JSON with sorted keys, so signatures and AAD are stable across peers. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function signData(privPem: string, data: string): string {
  return sign(null, Buffer.from(data), createPrivateKey(privPem)).toString('base64');
}

export function verifyData(pubB64: string, data: string, sigB64: string): boolean {
  try {
    return verify(null, Buffer.from(data), importPublic(pubB64), Buffer.from(sigB64, 'base64'));
  } catch {
    return false;
  }
}

function sortPair(a: PublicIdentity, b: PublicIdentity): [PublicIdentity, PublicIdentity] {
  return a.signPub < b.signPub ? [a, b] : [b, a];
}

/** Symmetric key shared by two contacts: X25519 ECDH, then HKDF over both identities. */
export function contactKey(me: Identity, peer: PublicIdentity): Buffer {
  const shared = diffieHellman({
    privateKey: createPrivateKey(me.encPriv),
    publicKey: importPublic(peer.encPub),
  });
  const salt = createHash('sha256')
    .update(canonical(sortPair(publicOf(me), peer)))
    .digest();
  return Buffer.from(hkdfSync('sha256', shared, salt, Buffer.from('claudetunnel/v1/contact'), 32));
}

export function seal(key: Buffer, aad: string, plaintext: string): { nonce: string; body: string } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final(), cipher.getAuthTag()]);
  return { nonce: nonce.toString('base64'), body: ct.toString('base64') };
}

export function open(key: Buffer, aad: string, nonceB64: string, bodyB64: string): string {
  const buf = Buffer.from(bodyB64, 'base64');
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(0, buf.length - 16);
  const decipher = createDecipheriv('chacha20-poly1305', key, Buffer.from(nonceB64, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/**
 * Short authentication string, derived from both parties' public keys. Both sides
 * must compare it out-of-band. If the hub swapped a key during discovery, the two
 * sides compute different strings.
 */
export function sas(a: PublicIdentity, b: PublicIdentity): string {
  const [x, y] = sortPair(a, b);
  const n = createHash('sha256')
    .update(`claudetunnel/v1/sas|${canonical([x, y])}`)
    .digest()
    .readUInt32BE(0) % 1_000_000;
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

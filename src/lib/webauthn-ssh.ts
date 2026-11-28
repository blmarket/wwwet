import { decode as decodeCbor, decodeFirst as decodeCborFirst } from 'cborg';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type BinaryInput = ArrayBuffer | Uint8Array;

export interface WebAuthnSshSignatureInput {
  authenticatorData: BinaryInput;
  clientDataJSON: string | BinaryInput;
  derSignature: BinaryInput;
  origin?: string;
}

export interface ParsedWebAuthnRegistration {
  credentialId: Uint8Array<ArrayBuffer>;
  credentialIdB64Url: string;
  qBytes: Uint8Array<ArrayBuffer>;
}

export interface WebAuthnKeyMeta {
  rpId: string;
  credentialIdB64Url: string;
  qBytesB64: string;
  publicKeyBlobB64: string;
  authorizedKeysLine: string;
}

export interface RegisterWebAuthnOptions {
  rpId?: string;
  rpName?: string;
  userName?: string;
  authenticatorAttachment?: AuthenticatorAttachment;
}

export interface SshPublicKeySigner {
  algorithm: string;
  publicKeyBlob: Uint8Array<ArrayBuffer>;
  sign(signingBlob: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
}

function toU8(input: BinaryInput): Uint8Array<ArrayBuffer> {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input);
  }
  return new Uint8Array(input);
}

export function u8ToB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function b64ToU8(str: string): Uint8Array<ArrayBuffer> {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function u8ToB64Url(bytes: Uint8Array): string {
  return u8ToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64UrlToU8(str: string): Uint8Array<ArrayBuffer> {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return b64ToU8(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

export function sshString(data: string | BinaryInput): Uint8Array<ArrayBuffer> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : toU8(data);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}

export function sshUint32(val: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, val >>> 0, false);
  return out;
}

export function sshMpint(rawBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  let start = 0;
  while (start < rawBytes.length && rawBytes[start] === 0) start++;
  if (start === rawBytes.length) return sshString(new Uint8Array(0));
  const slice = rawBytes.subarray(start);
  if (slice[0] & 0x80) {
    const padded = new Uint8Array(slice.length + 1);
    padded[0] = 0;
    padded.set(slice, 1);
    return sshString(padded);
  }
  return sshString(slice);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * Parse ASN.1 DER-encoded ECDSA signature (SEQUENCE { INTEGER r, INTEGER s })
 * into raw r and s big-endian byte arrays.
 */
export function parseDerEcdsaSignature(der: BinaryInput): {
  r: Uint8Array<ArrayBuffer>;
  s: Uint8Array<ArrayBuffer>;
} {
  const u8 = toU8(der);
  let pos = 0;
  if (u8[pos++] !== 0x30) throw new Error('Invalid DER ECDSA signature: expected SEQUENCE');
  let seqLen = u8[pos++];
  if (seqLen & 0x80) {
    const nBytes = seqLen & 0x7f;
    seqLen = 0;
    for (let i = 0; i < nBytes; i++) seqLen = (seqLen << 8) | u8[pos++];
  }
  if (u8[pos++] !== 0x02) throw new Error('Invalid DER ECDSA signature: expected INTEGER r');
  const rLen = u8[pos++];
  const r = u8.slice(pos, pos + rLen);
  pos += rLen;

  if (u8[pos++] !== 0x02) throw new Error('Invalid DER ECDSA signature: expected INTEGER s');
  const sLen = u8[pos++];
  const s = u8.slice(pos, pos + sLen);
  return { r, s };
}

/**
 * Build OpenSSH public key wire blob for sk-ecdsa-sha2-nistp256@openssh.com.
 */
export function buildSkEcdsaPublicKeyBlob(
  qBytes: Uint8Array,
  application: string
): Uint8Array<ArrayBuffer> {
  if (qBytes.length !== 65 || qBytes[0] !== 0x04) {
    throw new Error('Expected 65-byte uncompressed P-256 point');
  }
  return concatBytes(
    sshString('sk-ecdsa-sha2-nistp256@openssh.com'),
    sshString('nistp256'),
    sshString(qBytes),
    sshString(application)
  );
}

/**
 * Format an OpenSSH authorized_keys line for a WebAuthn ES256 credential.
 */
export function formatAuthorizedKeysLine(
  qBytes: Uint8Array,
  application: string,
  comment = 'webssh-webauthn'
): string {
  const blob = buildSkEcdsaPublicKeyBlob(qBytes, application);
  return `sk-ecdsa-sha2-nistp256@openssh.com ${u8ToB64(blob)} ${comment}`;
}

/**
 * Pack a WebAuthn assertion into OpenSSH's webauthn-sk-ecdsa-sha2-nistp256@openssh.com
 * wire signature format (PROTOCOL.u2f).
 */
export function buildWebAuthnSshSignature({
  authenticatorData,
  clientDataJSON,
  derSignature,
  origin,
}: WebAuthnSshSignatureInput): Uint8Array<ArrayBuffer> {
  const authData = toU8(authenticatorData);
  if (authData.length < 37) throw new Error('authenticatorData too short');

  const flags = authData[32];
  const counter = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);
  const extensions = authData.subarray(37);

  const clientDataBytes =
    typeof clientDataJSON === 'string'
      ? encoder.encode(clientDataJSON)
      : toU8(clientDataJSON);

  let resolvedOrigin = origin;
  if (!resolvedOrigin) {
    const parsed = JSON.parse(decoder.decode(clientDataBytes)) as { origin?: string };
    resolvedOrigin = parsed.origin;
  }
  if (!resolvedOrigin) {
    throw new Error('Missing origin in clientDataJSON');
  }

  const { r, s } = parseDerEcdsaSignature(derSignature);
  const ecdsaSig = concatBytes(sshMpint(r), sshMpint(s));

  return concatBytes(
    sshString('webauthn-sk-ecdsa-sha2-nistp256@openssh.com'),
    sshString(ecdsaSig),
    new Uint8Array([flags]),
    sshUint32(counter),
    sshString(resolvedOrigin),
    sshString(clientDataBytes),
    sshString(extensions)
  );
}

/**
 * Parse a WebAuthn attestationObject to extract credentialId + 65-byte uncompressed P-256 point.
 */
export function parseWebAuthnRegistrationP256(
  attestationObjectBuf: BinaryInput
): ParsedWebAuthnRegistration {
  const attObj: unknown = decodeCbor(toU8(attestationObjectBuf), { useMaps: true });
  if (!(attObj instanceof Map)) throw new Error('Invalid attestationObject');
  const authData: unknown = attObj.get('authData');
  if (!(authData instanceof Uint8Array) || authData.length < 55) {
    throw new Error('Invalid authData in attestationObject');
  }
  const flags = authData[32];
  if (!(flags & 0x40)) throw new Error('Attested credential data flag not set');

  const dv = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const credIdLen = dv.getUint16(53, false);
  const credentialId = authData.slice(55, 55 + credIdLen);
  const [coseKey] = decodeCborFirst(authData.subarray(55 + credIdLen), { useMaps: true }) as [
    unknown,
    Uint8Array,
  ];

  if (!(coseKey instanceof Map)) throw new Error('Invalid COSE key');
  const kty = coseKey.get(1);
  const alg = coseKey.get(3);
  const crv = coseKey.get(-1);
  const x = coseKey.get(-2);
  const y = coseKey.get(-3);

  if (
    kty !== 2 ||
    alg !== -7 ||
    crv !== 1 ||
    !(x instanceof Uint8Array) ||
    !(y instanceof Uint8Array)
  ) {
    throw new Error(`Expected ES256 (P-256) WebAuthn key (got kty=${String(kty)}, alg=${String(alg)}, crv=${String(crv)})`);
  }
  if (x.length !== 32 || y.length !== 32) {
    throw new Error(`Unexpected P-256 coordinate length: x=${x.length}, y=${y.length}`);
  }

  const qBytes = new Uint8Array(65);
  qBytes[0] = 0x04;
  qBytes.set(x, 1);
  qBytes.set(y, 33);

  return {
    credentialId,
    credentialIdB64Url: u8ToB64Url(credentialId),
    qBytes,
  };
}

/**
 * Browser helper: register a new ES256 (P-256) hardware WebAuthn credential for OpenSSH.
 */
export async function registerWebAuthnSshKey({
  rpId = window.location.hostname,
  rpName = 'webssh',
  userName = 'user',
  authenticatorAttachment,
}: RegisterWebAuthnOptions = {}): Promise<WebAuthnKeyMeta> {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const authenticatorSelection: AuthenticatorSelectionCriteria = {
    residentKey: 'preferred',
    userVerification: 'preferred',
  };
  if (authenticatorAttachment) {
    authenticatorSelection.authenticatorAttachment = authenticatorAttachment;
  }

  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: rpName, id: rpId },
      user: {
        id: encoder.encode(userName),
        name: userName,
        displayName: userName,
      },
      // OpenSSH webauthn-sk only supports ES256 (P-256, COSE alg -7)
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 60000,
      attestation: 'none',
      authenticatorSelection,
    },
  })) as PublicKeyCredential | null;

  if (!cred) throw new Error('WebAuthn registration cancelled');
  const response = cred.response as AuthenticatorAttestationResponse;
  const parsed = parseWebAuthnRegistrationP256(response.attestationObject);
  const publicKeyBlob = buildSkEcdsaPublicKeyBlob(parsed.qBytes, rpId);
  const authorizedKeysLine = formatAuthorizedKeysLine(parsed.qBytes, rpId, `${userName}@${rpId}`);

  return {
    rpId,
    credentialIdB64Url: parsed.credentialIdB64Url,
    qBytesB64: u8ToB64(parsed.qBytes),
    publicKeyBlobB64: u8ToB64(publicKeyBlob),
    authorizedKeysLine,
  };
}

/**
 * Create a browser WebAuthn SSH signer compatible with SshClient.authenticatePublicKey().
 */
export function createBrowserWebAuthnSigner({
  rpId,
  credentialIdB64Url,
  qBytesB64,
}: Pick<WebAuthnKeyMeta, 'rpId' | 'credentialIdB64Url' | 'qBytesB64'>): SshPublicKeySigner {
  const qBytes = b64ToU8(qBytesB64);
  const publicKeyBlob = buildSkEcdsaPublicKeyBlob(qBytes, rpId);
  const credIdBytes = b64UrlToU8(credentialIdB64Url);

  return {
    algorithm: 'webauthn-sk-ecdsa-sha2-nistp256@openssh.com',
    publicKeyBlob,
    async sign(signingBlob: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
      // OpenSSH webauthn_check_prepare_hash expects base64url(signingBlob) directly
      // as clientData.challenge (see ssh-ecdsa-sk.c).
      const assertion = (await navigator.credentials.get({
        publicKey: {
          challenge: signingBlob,
          rpId,
          allowCredentials: [{ type: 'public-key', id: credIdBytes }],
          userVerification: 'preferred',
          timeout: 60000,
        },
      })) as PublicKeyCredential | null;
      if (!assertion) throw new Error('WebAuthn assertion cancelled');
      const response = assertion.response as AuthenticatorAssertionResponse;

      return buildWebAuthnSshSignature({
        authenticatorData: response.authenticatorData,
        clientDataJSON: response.clientDataJSON,
        derSignature: response.signature,
      });
    },
  };
}

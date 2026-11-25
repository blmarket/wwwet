import { decode as decodeCbor, decodeFirst as decodeCborFirst } from './cbor.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function u8ToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function b64ToU8(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function u8ToB64Url(bytes) {
  return u8ToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64UrlToU8(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return b64ToU8(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

export function sshString(data) {
  const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}

export function sshUint32(val) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, val >>> 0, false);
  return out;
}

export function sshMpint(rawBytes) {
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

export function concatBytes(...parts) {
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
export function parseDerEcdsaSignature(der) {
  const u8 = new Uint8Array(der);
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
 *
 * @param {Uint8Array} qBytes - 65-byte uncompressed P-256 point (0x04 || x || y)
 * @param {string} application - WebAuthn RP ID (e.g. "ssh.blmarket.net")
 */
export function buildSkEcdsaPublicKeyBlob(qBytes, application) {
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
export function formatAuthorizedKeysLine(qBytes, application, comment = 'webssh-webauthn') {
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
}) {
  const authData = new Uint8Array(authenticatorData);
  if (authData.length < 37) throw new Error('authenticatorData too short');

  const flags = authData[32];
  const counter = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);
  const extensions = authData.subarray(37);

  const clientDataBytes =
    typeof clientDataJSON === 'string'
      ? encoder.encode(clientDataJSON)
      : new Uint8Array(clientDataJSON);

  let resolvedOrigin = origin;
  if (!resolvedOrigin) {
    const parsed = JSON.parse(decoder.decode(clientDataBytes));
    resolvedOrigin = parsed.origin;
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
export function parseWebAuthnRegistrationP256(attestationObjectBuf) {
  const attObj = decodeCbor(new Uint8Array(attestationObjectBuf));
  if (!(attObj instanceof Map)) throw new Error('Invalid attestationObject');
  const authData = attObj.get('authData');
  if (!(authData instanceof Uint8Array) || authData.length < 55) {
    throw new Error('Invalid authData in attestationObject');
  }
  const flags = authData[32];
  if (!(flags & 0x40)) throw new Error('Attested credential data flag not set');

  const dv = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const credIdLen = dv.getUint16(53, false);
  const credentialId = authData.slice(55, 55 + credIdLen);
  const { value: coseKey } = decodeCborFirst(authData, 55 + credIdLen);

  if (!(coseKey instanceof Map)) throw new Error('Invalid COSE key');
  const kty = coseKey.get(1);
  const alg = coseKey.get(3);
  const crv = coseKey.get(-1);
  const x = coseKey.get(-2);
  const y = coseKey.get(-3);

  if (kty !== 2 || alg !== -7 || crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) {
    throw new Error(`Expected ES256 (P-256) WebAuthn key (got kty=${kty}, alg=${alg}, crv=${crv})`);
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
} = {}) {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const authenticatorSelection = {
    residentKey: 'preferred',
    userVerification: 'preferred',
  };
  if (authenticatorAttachment) {
    authenticatorSelection.authenticatorAttachment = authenticatorAttachment;
  }

  const cred = await navigator.credentials.create({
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
  });

  if (!cred) throw new Error('WebAuthn registration cancelled');
  const parsed = parseWebAuthnRegistrationP256(cred.response.attestationObject);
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
export function createBrowserWebAuthnSigner({ rpId, credentialIdB64Url, qBytesB64 }) {
  const qBytes = b64ToU8(qBytesB64);
  const publicKeyBlob = buildSkEcdsaPublicKeyBlob(qBytes, rpId);
  const credIdBytes = b64UrlToU8(credentialIdB64Url);

  return {
    algorithm: 'webauthn-sk-ecdsa-sha2-nistp256@openssh.com',
    publicKeyBlob,
    async sign(signingBlob) {
      // OpenSSH webauthn_check_prepare_hash expects base64url(signingBlob) directly
      // as clientData.challenge (see ssh-ecdsa-sk.c).
      const assertion = await navigator.credentials.get({
        publicKey: {
          challenge: signingBlob,
          rpId,
          allowCredentials: [{ type: 'public-key', id: credIdBytes }],
          userVerification: 'preferred',
          timeout: 60000,
        },
      });
      if (!assertion) throw new Error('WebAuthn assertion cancelled');

      return buildWebAuthnSshSignature({
        authenticatorData: assertion.response.authenticatorData,
        clientDataJSON: assertion.response.clientDataJSON,
        derSignature: assertion.response.signature,
      });
    },
  };
}

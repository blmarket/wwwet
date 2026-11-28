import test from 'node:test';
import assert from 'node:assert/strict';
import { xsalsa20poly1305 } from '@noble/ciphers/salsa.js';
import { p256 } from '@noble/curves/nist.js';
import { encode as encodeCbor } from 'cborg';
import { EtCryptoHandler } from '../src/lib/et-client.ts';
import {
  parseDerEcdsaSignature,
  parseWebAuthnRegistrationP256,
} from '../src/lib/webauthn-ssh.ts';

function hexToU8(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function u8ToHex(u8: Uint8Array): string {
  return Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
}

test('XSalsa20-Poly1305 matches official NaCl secretbox test vector', () => {
  // Standard NaCl / libsodium test vector from secretbox.c
  const key = hexToU8(
    '1b27556473e985d462cd51197a9a46c76009549eac6474f206c4ee0844f68389'
  );
  const nonce = hexToU8('69696ee955b62b73cd62bda875fc73d68219e0036b7a0b37');
  const message = hexToU8(
    'be075fc53c81f2d5cf141316ebeb0c7b' +
      '5228c52a4c62cbd44b66849b64244ffc' +
      'e5ecbaaf33bd751a1ac728d45e6c6129' +
      '6cdc3c01233561f41db66cce314adb31' +
      '0e3be8250c46f06dceea3a7fa1348057' +
      'e2f6556ad6b1318a024a838f21af1fde' +
      '048977eb48f59ffd4924ca1c60902e52' +
      'f0a089bc76897040e082f93776384864' +
      '5e0705'
  );
  const expectedBox = hexToU8(
    'f3ffc7703f9400e52a7dfb4b3d3305d9' +
      '8e993b9f48681273c29650ba32fc76ce' +
      '48332ea7164d96a4476fb8c531a1186a' +
      'c0dfc17c98dce87b4da7f011ec48c972' +
      '71d2c20f9b928fe2270d6fb863d51738' +
      'b48eeee314a7cc8ab932164548e526ae' +
      '90224368517acfeabd6bb3732bc0e9da' +
      '99832b61ca01b6de56244a9e88d5f9b3' +
      '7973f622a43d14a6599b1f654cb45a74' +
      'e355a5'
  );

  const boxed = xsalsa20poly1305(key, nonce).encrypt(message);
  assert.deepEqual(boxed, expectedBox);
  assert.deepEqual(xsalsa20poly1305(key, nonce).decrypt(boxed), message);

  // Tamper with a byte -> must throw
  const tampered = new Uint8Array(boxed);
  tampered[20] ^= 0x01;
  assert.throws(() => xsalsa20poly1305(key, nonce).decrypt(tampered));

  // EtCryptoHandler roundtrip across sizes + tamper rejection
  const writer = new EtCryptoHandler(key, 0);
  const reader = new EtCryptoHandler(key, 0);
  for (const len of [0, 1, 15, 16, 31, 32, 33, 63, 64, 65, 200, 1024]) {
    const plain = new Uint8Array(len);
    for (let i = 0; i < len; i++) plain[i] = (i * 37) & 0xff;
    const c = writer.encrypt(plain);
    assert.equal(c.length, len + 16);
    const p = reader.decrypt(c);
    assert.equal(u8ToHex(p), u8ToHex(plain));
  }
  const bad = writer.encrypt(new Uint8Array([1, 2, 3]));
  bad[0] ^= 0xff;
  assert.throws(() => reader.decrypt(bad), /ET decrypt failed/);
});

test('parseWebAuthnRegistrationP256 decodes CBOR attestationObject with trailing extensions', () => {
  const credentialId = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
  const x = new Uint8Array(32).fill(0x11);
  const y = new Uint8Array(32).fill(0x22);
  const coseKey = new Map<number, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, x],
    [-3, y],
  ]);
  const coseBytes = encodeCbor(coseKey);
  const extBytes = encodeCbor({ credProps: { rk: true } });

  const authData = new Uint8Array(55 + credentialId.length + coseBytes.length + extBytes.length);
  authData[32] = 0x40 | 0x80 | 0x01; // AT + ED + UP
  new DataView(authData.buffer).setUint16(53, credentialId.length, false);
  authData.set(credentialId, 55);
  authData.set(coseBytes, 55 + credentialId.length);
  authData.set(extBytes, 55 + credentialId.length + coseBytes.length);

  const attestationObject = encodeCbor({ fmt: 'none', attStmt: {}, authData });
  const parsed = parseWebAuthnRegistrationP256(attestationObject);

  assert.deepEqual(parsed.credentialId, credentialId);
  assert.equal(parsed.qBytes.length, 65);
  assert.equal(parsed.qBytes[0], 0x04);
  assert.deepEqual(parsed.qBytes.subarray(1, 33), x);
  assert.deepEqual(parsed.qBytes.subarray(33, 65), y);
});

test('parseDerEcdsaSignature parses valid DER and rejects malformed DER', () => {
  const sk = p256.utils.randomSecretKey();
  const der = p256.sign(new Uint8Array(32).fill(0x42), sk, { format: 'der' });
  const { r, s } = parseDerEcdsaSignature(der);
  assert.equal(r.length, 32);
  assert.equal(s.length, 32);

  // Trailing garbage must be rejected
  const withTrailing = new Uint8Array(der.length + 1);
  withTrailing.set(der, 0);
  withTrailing[der.length] = 0x00;
  assert.throws(() => parseDerEcdsaSignature(withTrailing));

  // Truncated DER must be rejected
  assert.throws(() => parseDerEcdsaSignature(der.subarray(0, der.length - 2)));
});

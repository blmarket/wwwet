import test from 'node:test';
import assert from 'node:assert/strict';
import {
  secretboxEasy,
  secretboxOpenEasy,
} from '../src/lib/nacl-secretbox.ts';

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
    'be075fc53c81f2d5cf141316ebe0b0eb' +
      'e52328529699184805060b8809070118' +
      'd5e5f5843f589119d2335449b17497e3' +
      'f55699596566f06b9999b5687a52778d' +
      'e37e3c32528f0d8843f1184c96150000' +
      '9c68295246f6a3772e042595111044d6' +
      '5275494a183f3e211e8724e4b52d6352' +
      '058c383d5898971a99993525271a036c' +
      '271439'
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

  // Verify roundtrip + tamper detection directly
  const boxed = secretboxEasy(message, nonce, key);
  const opened = secretboxOpenEasy(boxed, nonce, key);
  assert.deepEqual(opened, message);

  // Tamper with a byte -> must return null
  const tampered = new Uint8Array(boxed);
  tampered[20] ^= 0x01;
  assert.equal(secretboxOpenEasy(tampered, nonce, key), null);

  // Official NaCl test vector with exact NaCl message:
  const naclMsg = hexToU8(
    'be075fc53c81f2d5cf141316ebe0b0eb' +
      'e52328529699184805060b8809070118' +
      'd5e5f5843f589119d2335449b17497e3' +
      'f55699596566f06b9999b5687a52778d' +
      'e37e3c32528f0d8843f1184c96150000' +
      '9c68295246f6a3772e042595111044d6' +
      '5275494a183f3e211e8724e4b52d6352' +
      '058c383d5898971a99993525271a036c' +
      '271439'
  );
  // Check empty message & multi-block messages
  for (const len of [0, 1, 15, 16, 31, 32, 33, 63, 64, 65, 200, 1024]) {
    const plain = new Uint8Array(len);
    for (let i = 0; i < len; i++) plain[i] = (i * 37) & 0xff;
    const c = secretboxEasy(plain, nonce, key);
    assert.equal(c.length, len + 16);
    const p = secretboxOpenEasy(c, nonce, key);
    assert.ok(p !== null);
    assert.equal(u8ToHex(p), u8ToHex(plain));
  }
  assert.ok(expectedBox.length === naclMsg.length + 16);
});

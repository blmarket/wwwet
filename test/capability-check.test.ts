import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCapabilities } from '../src/lib/capability-check.ts';

test('checkCapabilities succeeds when WASM and blob images are allowed', async () => {
  const res = await checkCapabilities({
    probeBlobImage: async () => 'allowed',
  });
  assert.equal(res.ok, true);
  assert.equal(res.imageDisplaySupported, true);
  assert.equal(res.wasmStatus, 'allowed');
  assert.equal(res.blobImageStatus, 'allowed');
  assert.deepEqual(res.warnings, []);
  assert.equal(res.title, '');
  assert.equal(res.hint, '');
});

test('checkCapabilities reports both WASM and blob: CSP restrictions', async () => {
  const res = await checkCapabilities({
    probeWasm: async () => 'blocked-csp',
    probeBlobImage: async () => 'blocked-csp',
  });
  assert.equal(res.ok, false);
  assert.equal(res.imageDisplaySupported, false);
  assert.equal(res.warnings.length, 2);
  assert.equal(res.warnings[0]?.id, 'csp-wasm-image');
  assert.equal(res.warnings[1]?.id, 'csp-blob-image');
  assert.match(res.title, /Content-Security-Policy/i);
  assert.match(res.warnings[0]!.message, /WebAssembly/i);
  assert.match(res.hint, /wasm-unsafe-eval/);
  assert.match(res.hint, /blob:/);
});

test('checkCapabilities reports WASM-only CSP restriction', async () => {
  const res = await checkCapabilities({
    probeWasm: async () => 'blocked-csp',
    probeBlobImage: async () => 'allowed',
  });
  assert.equal(res.ok, false);
  assert.equal(res.imageDisplaySupported, false);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0]?.id, 'csp-wasm-image');
  assert.match(res.hint, /wasm-unsafe-eval/);
  assert.doesNotMatch(res.hint, /blob:/);
});

test('checkCapabilities reports blob:-only CSP restriction while keeping imageDisplaySupported', async () => {
  const res = await checkCapabilities({
    probeWasm: async () => 'allowed',
    probeBlobImage: async () => 'blocked-csp',
  });
  assert.equal(res.ok, false);
  assert.equal(res.imageDisplaySupported, true);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0]?.id, 'csp-blob-image');
  assert.match(res.hint, /img-src/);
  assert.match(res.hint, /blob:/);
});

test('checkCapabilities reports unsupported WebAssembly cleanly', async () => {
  const res = await checkCapabilities({
    probeWasm: async () => 'unsupported',
    probeBlobImage: async () => 'skipped',
  });
  assert.equal(res.ok, false);
  assert.equal(res.imageDisplaySupported, false);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0]?.id, 'wasm-unsupported');
  assert.match(res.title, /WebAssembly/i);
});

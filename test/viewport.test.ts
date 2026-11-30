import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeViewportLayout } from '../src/lib/viewport.ts';

test('computeViewportLayout falls back cleanly when visualViewport is unavailable', () => {
  assert.deepEqual(computeViewportLayout(1024, null), {
    heightPx: null,
    offsetTopPx: 0,
    keyboardOpen: false,
    isZoomed: false,
  });
});

test('computeViewportLayout tracks full visual viewport when keyboard is closed', () => {
  assert.deepEqual(
    computeViewportLayout(1180, {
      height: 1180,
      width: 820,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
    }),
    {
      heightPx: 1180,
      offsetTopPx: 0,
      keyboardOpen: false,
      isZoomed: false,
    }
  );
});

test('computeViewportLayout shrinks height and tracks offsetTop when iPad keyboard is deployed', () => {
  assert.deepEqual(
    computeViewportLayout(1180, {
      height: 762.4,
      width: 820,
      offsetTop: 148.6,
      offsetLeft: 0,
      scale: 1,
    }),
    {
      heightPx: 762,
      offsetTopPx: 149,
      keyboardOpen: true,
      isZoomed: false,
    }
  );
});

test('computeViewportLayout detects iPad hardware keyboard shortcut bar as keyboardOpen', () => {
  const layout = computeViewportLayout(1180, {
    height: 1125,
    width: 820,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
  });
  assert.equal(layout.heightPx, 1125);
  assert.equal(layout.keyboardOpen, true);
  assert.equal(layout.isZoomed, false);
});

test('computeViewportLayout ignores pinch-zoomed visual viewport', () => {
  assert.deepEqual(
    computeViewportLayout(1180, {
      height: 590,
      width: 410,
      offsetTop: 200,
      offsetLeft: 100,
      scale: 2,
    }),
    {
      heightPx: null,
      offsetTopPx: 0,
      keyboardOpen: false,
      isZoomed: true,
    }
  );
});

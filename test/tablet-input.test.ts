import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserEtSession } from './helpers/et-backend.ts';

test('two-finger taps toggle terminal focus without a toolbar', async (t) => {
  const session = await startBrowserEtSession({
    tmpPrefix: 'wwwet-tablet-',
    viewport: { width: 1024, height: 768, mobile: true },
    touchEmulation: true,
  });
  if (!session) return t.skip('Live ET test dependencies unavailable');
  const { cdp } = session;
  const focused = () => cdp.evaluate<boolean>("document.activeElement.matches('.xterm-helper-textarea')");
  const points = [{ id: 1, x: 200, y: 200 }, { id: 2, x: 300, y: 200 }];
  const touch = (type: string, touchPoints = points) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const tap = async () => {
    await touch('touchStart');
    await touch('touchEnd', []);
  };
  try {
    await tap();
    assert.equal(await focused(), true);
    await tap();
    assert.equal(await focused(), false);
    await touch('touchStart');
    await touch('touchMove', [points[0], { ...points[1], x: 360 }]);
    await touch('touchEnd', []);
    assert.equal(await focused(), false);
    await tap();
    assert.equal(await focused(), true);
  } finally {
    await session.close();
  }
});

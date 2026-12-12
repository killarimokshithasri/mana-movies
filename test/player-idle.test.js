import test from 'node:test';
import assert from 'node:assert/strict';

import { IDLE_HIDE_MS, canAutoHide, createIdleTimer } from '../client/src/playerIdle.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('controls hide after exactly 2 seconds of inactivity', () => {
  assert.equal(IDLE_HIDE_MS, 2000);
});

test('auto-hide only applies to a playing, untouched video', () => {
  assert.equal(canAutoHide({ playing: true }), true);
  assert.equal(canAutoHide({ playing: false }), false, 'paused video keeps controls visible');
  assert.equal(canAutoHide({ playing: true, ended: true }), false);
  assert.equal(canAutoHide({ playing: true, interacting: true }), false, 'seeking or dragging volume');
  assert.equal(canAutoHide({ playing: true, focusVisible: true }), false, 'keyboard/accessibility focus');
  assert.equal(canAutoHide({}), false);
  assert.equal(canAutoHide(null), false);
});

test('hides once the inactivity delay elapses while playing', async () => {
  let hidden = 0;
  const timer = createIdleTimer({ delay: 25, canHide: () => true, onHide: () => { hidden += 1; } });
  timer.start();
  await sleep(60);
  assert.equal(hidden, 1);
});

test('never hides while paused, seeking or keyboard focused', async () => {
  let hidden = 0;
  let state = { playing: false };
  const timer = createIdleTimer({ delay: 20, canHide: () => canAutoHide(state), onHide: () => { hidden += 1; } });

  timer.start();
  await sleep(50);
  assert.equal(hidden, 0);

  state = { playing: true, interacting: true };
  timer.start();
  await sleep(50);
  assert.equal(hidden, 0);

  state = { playing: true, focusVisible: true };
  timer.start();
  await sleep(50);
  assert.equal(hidden, 0);

  state = { playing: true };
  timer.start();
  await sleep(50);
  assert.equal(hidden, 1, 'playback without interaction hides the controls');
});

test('mouse movement restarts the countdown instead of hiding early', async () => {
  let hidden = 0;
  const timer = createIdleTimer({ delay: 40, canHide: () => true, onHide: () => { hidden += 1; } });
  timer.start();
  await sleep(25);
  timer.start();
  await sleep(25);
  assert.equal(hidden, 0, 'activity before the deadline keeps controls visible');
  await sleep(40);
  assert.equal(hidden, 1);
});

test('stop() cancels a pending hide so no timer leaks', async () => {
  let hidden = 0;
  const timer = createIdleTimer({ delay: 20, canHide: () => true, onHide: () => { hidden += 1; } });
  timer.start();
  assert.equal(timer.isPending(), true);
  timer.stop();
  assert.equal(timer.isPending(), false);
  await sleep(50);
  assert.equal(hidden, 0);
});

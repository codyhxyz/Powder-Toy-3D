import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlowViewLog, frameCost, meanCost, SLOW_VIEW } from './slowViews.js';

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
const landedFrame = (marchMs, physicsMs) => ({
  passes: [
    { name: 'mesh ground', start: 0, gpu: marchMs, owner: null },
    { name: 'v2 blocks', start: marchMs, gpu: physicsMs, owner: 'physics' },
    { name: 'broken', start: null, gpu: null, owner: null },
  ],
  coverage: { busyMs: marchMs + physicsMs },
});
function session() {
  const store = memory();
  let pose = 'level', t = 0;
  const log = createSlowViewLog({ state: () => ({ pose }), store, clock: () => 'now' });
  // frames at the intervals given (ms, cycled), each landing a frame of the cost given
  const run = (seconds, intervals, cost, look = pose) => {
    pose = look;
    for (let end = t + seconds, i = 0; t < end; i++) {
      const dt = intervals[i % intervals.length];
      t += dt / 1000;
      log.landed(landedFrame(...cost));
      log.frame(dt, 2, t);
    }
  };
  return { log, run, hitch: (ms) => { t += ms / 1000; log.frame(ms, 2, t); } };
}

test('a landed frame: passes by name, physics apart', () => {
  const c = frameCost(landedFrame(6, 4));
  assert.deepEqual(c, { busyMs: 10, physicsMs: 4, passes: { 'mesh ground': 6, 'v2 blocks': 4 } });
  assert.deepEqual(meanCost([c, frameCost(landedFrame(8, 4))]), { frames: 2, busyMs: 11, physicsMs: 4, passes: [['mesh ground', 7], ['v2 blocks', 4]] });
  assert.equal(meanCost([]), null);
});

test('a steady rate, and one mixing one- and two-refresh frames, record nothing', () => {
  const { log, run } = session();
  run(5, [16.7], [6, 4]);
  run(5, [16.7, 33.3, 16.7], [8, 6]);   // 45 fps: the Lab's normal
  assert.deepEqual(log.records, []);
});

test('a view that turns slow is recorded once, with the normal picture before it', () => {
  const { log, run } = session();
  run(5, [16.7, 33.3, 16.7], [8, 6]);
  run(6, [50], [24, 10], 'up');   // 20 fps for as long as the player looks there
  const [r, ...more] = log.records;
  assert.equal(more.length, 0);
  assert.equal(r.at, 'now');
  assert.equal(r.slow.pose, 'up');
  assert.equal(r.normal.pose, 'level');
  assert.ok(r.slow.frameMs > SLOW_VIEW.SLOW_MS && r.normal.frameMs < 24);
  assert.equal(r.slow.cpuMs, 2);
  // the picture is the latest landed frames': mostly the slow view's by the time the mean interval says so
  const [name, ms] = r.slow.gpu.passes[0];
  assert.equal(name, 'mesh ground');
  assert.ok(ms > 16 && r.normal.gpu.passes[0][1] === 8, `mesh ground ${ms}`);
  // back to normal, then slow again: a second record
  run(5, [16.7, 33.3, 16.7], [8, 6], 'level');
  run(3, [33.3], [14, 10], 'side');   // 30 fps counts too
  assert.deepEqual(log.records.map((x) => x.slow.pose), ['up', 'side']);
});

test('a page held at 30 Hz from the start is not a slow view; a hitch starts the window over', () => {
  const { log, run, hitch } = session();
  run(10, [33.3], [6, 4]);
  assert.deepEqual(log.records, []);
  const b = session();
  b.run(5, [16.7], [6, 4]);
  for (let i = 0; i < 20; i++) { b.hitch(400); b.run(0.2, [16.7], [6, 4]); }   // compiles, a hidden tab
  assert.deepEqual(b.log.records, []);
  hitch(0);   // (a settled view: the window starts over, nothing thrown)
});

test('the newest records are kept', () => {
  const { log, run } = session();
  for (let i = 0; i < SLOW_VIEW.KEPT + 3; i++) { run(3, [16.7], [6, 4], 'level'); run(3, [50], [24, 10], `slow ${i}`); }
  const poses = log.records.map((r) => r.slow.pose);
  assert.equal(poses.length, SLOW_VIEW.KEPT);
  assert.equal(poses.at(-1), `slow ${SLOW_VIEW.KEPT + 2}`);
});

test('a state that throws is kept in the picture, not thrown into the frame', (t) => {
  t.mock.method(console, 'error', () => {});
  const store = memory();
  const log = createSlowViewLog({ state: () => { throw new Error('no camera'); }, store, clock: () => 'now' });
  let s = 0;
  const run = (n, dt) => { for (let i = 0; i < n; i++) { s += dt / 1000; log.landed(landedFrame(6, 4)); log.frame(dt, 2, s); } };
  run(200, 16.7); run(60, 50);
  assert.match(log.records[0].slow.stateError, /no camera/);
  assert.equal(log.records[0].slow.gpu.frames, SLOW_VIEW.LANDED);
});

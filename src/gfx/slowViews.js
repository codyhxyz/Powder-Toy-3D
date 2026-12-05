// The slow-view record: when the frame rate falls, what the frames cost and where the player looked, kept
// across reloads beside the last frame error (gfx/gpuLoss.js). The user's "I look up at one spot and it
// drops to 20 fps" (2026-12-04) left nothing to read: the profiler was off, and the spot was in a build
// of their own. Now the next one does, with no setting to turn on: a flight recorder, as Minecraft's F3
// frame-time graph and Source's `host_framerate` logs are always there to read after the fact.
//
// A record holds two pictures of the same session: `slow`, taken as the view turned slow, and `normal`,
// the last one taken while the rate was near the session's best. Each is the mean of the latest landed
// frames' GPU passes (their timestamps: on while this client's physics runs, app.js gpu.timing.background),
// the tick's CPU time, and the app's state (the eye, its direction, the render size, the physics budget).
// The difference between the two is what the slow view costs.
//
// Per-pass times on Apple span neighbouring work (research/apple-metal/KNOWLEDGE.md 1.2): read which pass
// grew between the two pictures, not a pass's ms as its exact cost. `busyMs` (the frame's union) is exact.
//
//   const slowViews = createSlowViewLog({ state: () => ({ … }) });
//   gpu.timing.addFrameListener((f) => slowViews.landed(f));
//   slowViews.frame(frameDtMs, cpuMs, seconds);   // once a counted tick
//   slowViews.records                             // (__app.slowViews: newest last)
import { busyMs } from '../gpu/timing.js';

export const SLOW_VIEW = {
  STORE: 'powder-toy-3d:slowViews',
  WINDOW: 30,       // frame intervals averaged: half a second at 60 fps, 1.5 s at 20
  SLOW_MS: 28,      // a mean interval past this (under ~36 fps: frames taking two refreshes or more)...
  RATIO: 1.4,       // ...and past this × the session's recent best is a slow view (a page held at 30 Hz isn't)
  CLEAR: 0.85,      // the view is over once the mean is back under this × the level that started it
  BEST_S: 60,       // s the best mean interval is remembered for
  NORMAL: 1.15,     // a mean within this × the best is the session's normal: its picture is the reference
  SAMPLE_S: 1,      // s between pictures of the normal state (and between entries of the best's history)
  HITCH_MS: 250,    // a longer interval is a hitch or a hidden tab, not a view's cost: the window starts over
  LANDED: 16,       // landed frames a picture averages
  PASSES: 20,       // of a picture's passes kept, the costliest first
  KEPT: 12,         // records kept
};
const PHYSICS = 'physics';   // v2/host.js PHYSICS_PASS (not imported: host.js imports the renderer's modules)
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

/** A landed frame (gpu/timing.js addFrameListener's) as { busyMs, physicsMs, passes: { name: ms } }. */
export function frameCost({ passes, coverage }) {
  const by = {};
  for (const p of passes) if (p.gpu != null) by[p.name] = (by[p.name] ?? 0) + p.gpu;
  return { busyMs: coverage?.busyMs ?? null, physicsMs: busyMs(passes.filter((p) => p.owner === PHYSICS)), passes: by };
}

/** The mean of frames' costs: { frames, busyMs, physicsMs, passes: [[name, ms], …] }, the costliest passes first. */
export function meanCost(frames, top = SLOW_VIEW.PASSES) {
  if (!frames.length) return null;
  const sum = {};
  for (const f of frames) for (const [name, ms] of Object.entries(f.passes)) sum[name] = (sum[name] ?? 0) + ms;
  const busy = frames.map((f) => f.busyMs).filter((v) => v != null);
  return {
    frames: frames.length, busyMs: busy.length ? r2(mean(busy)) : null, physicsMs: r2(mean(frames.map((f) => f.physicsMs))),
    passes: Object.entries(sum).sort((a, b) => b[1] - a[1]).slice(0, top).map(([name, ms]) => [name, r2(ms / frames.length)]),
  };
}

/**
 * @param {{ state: () => object, store?: Storage | null, clock?: () => string }} opts state: the app's
 *   state for a picture (plain JSON); store: where records are kept (localStorage); clock: a record's date
 */
export function createSlowViewLog({ state, store = globalThis.localStorage ?? null, clock = () => new Date().toISOString() }) {
  const S = SLOW_VIEW;
  const intervals = [], cpu = [], landed = [], best = [];   // best: [seconds, mean interval] a SAMPLE_S
  let normal = null, slowFrom = null, sampledAt = -Infinity;
  const read = () => { try { return JSON.parse(store?.getItem(S.STORE) || '[]'); } catch { return []; } };
  const picture = (ms) => {
    const p = { frameMs: r2(ms), cpuMs: r2(mean(cpu)), gpu: meanCost(landed) };
    // (the app's state is read across many modules, and this runs inside the frame: a throw there is kept
    // in the picture and reported, it does not stop the game)
    try { Object.assign(p, state()); } catch (e) { p.stateError = String(e?.stack ?? e).slice(0, 600); console.error('slow-view record: state failed', e); }
    return p;
  };
  const restart = () => { intervals.length = 0; cpu.length = 0; landed.length = 0; };
  return {
    /** The records kept, oldest first: { at, slow, normal } (pictures: frameMs, cpuMs, gpu, the app's state). */
    get records() { return read(); },
    /** A frame's GPU times landed. */
    landed(f) {
      landed.push(frameCost(f));
      if (landed.length > S.LANDED) landed.shift();
    },
    /** A counted tick: `dtMs` since the last one, `cpuMs` its own time on the main thread, `t` the clock, s. */
    frame(dtMs, cpuMs, t) {
      if (!(dtMs > 0) || dtMs > S.HITCH_MS) { restart(); return; }
      intervals.push(dtMs); cpu.push(cpuMs);
      if (intervals.length > S.WINDOW) { intervals.shift(); cpu.shift(); }
      if (intervals.length < S.WINDOW) return;
      const ms = mean(intervals);
      while (best.length && t - best[0][0] > S.BEST_S) best.shift();
      const floor = best.length ? Math.min(...best.map((b) => b[1])) : ms;
      if (slowFrom !== null) {
        if (ms < S.CLEAR * slowFrom) slowFrom = null;
      } else if (ms >= S.SLOW_MS && ms >= S.RATIO * floor && landed.length) {
        slowFrom = ms;
        const records = [...read(), { at: clock(), slow: picture(ms), normal }].slice(-S.KEPT);
        try { store?.setItem(S.STORE, JSON.stringify(records)); } catch { /* storage full or unavailable: the record is lost, the game goes on */ }
      }
      if (t - sampledAt < S.SAMPLE_S) return;
      sampledAt = t;
      best.push([t, ms]);
      if (slowFrom === null && ms <= S.NORMAL * floor && landed.length) normal = picture(ms);
    },
  };
}

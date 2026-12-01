// Observe the shared device, not a list of rendering clients. Three, our
// frame wrapper and future clients all pass through the same encoder hooks.
// Every encoder of a frame takes its passes' query slots from that frame's
// pool; each resolves and copies its own slots when it finishes (independent
// encoders may finish and submit in a different order), and the pool is read
// back once, after the frame has ended and every encoder that took a slot has
// been submitted (or was dropped unsubmitted: abandoned, below).
export const MAX_TIMED_PASSES = 1024;   // timed passes per frame (a split big-map frame runs a few hundred)
// Query pools (a timestamp query set and its two buffers), made once when timing first
// turns on and reused: a frame that finds none free goes untimed. Made per encoder
// as needed before, the profiler on through a big map's load ran Metal out of counter
// sample buffers ("Cannot allocate sample buffer"), and that error stopped graphics
// (2026-10-24). One pool per encoder after that left post's passes untimed in every
// frame: a frame's dozen encoders (flushes) × the frames in flight took all 8 pools
// before post began (tools/profile.mjs, Lab, 2026-10-25). Pools are per frame now.
export const QUERY_POOLS = 8;
const RESOLVE_ALIGN_SLOTS = 16;   // 256 bytes of resolved timestamps (2 × 8 bytes a slot)
// A knocked-out pass's work (GpuTiming.knockout): these encoder calls are dropped, everything else
// (its attachments' load and store, its bindings) still runs.
const KNOCKOUT_CALLS = {
  render: new Set(['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect', 'executeBundles']),
  compute: new Set(['dispatchWorkgroups', 'dispatchWorkgroupsIndirect']),
};
const NOOP = () => {};
// The pass encoder with its draws or dispatches dropped.
function knockedOut(pass, kind) {
  const drop = KNOCKOUT_CALLS[kind];
  return new Proxy(pass, { get(t, k) { if (drop.has(k)) return NOOP; const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
}

// A frame's GPU busy time, ms: the union of its passes' [start, start + gpu] on the frame's timeline. Unlike the
// span (first start to last end) it leaves out the gaps where the GPU waited for the CPU's next submission, and
// overlapping passes count once (on Apple a render pass's timestamps run from its vertex stage's start to its
// fragment stage's end, overlapping its neighbours: research/apple-metal/KNOWLEDGE.md 1.2), so the sum of
// passes overstates it and the span counts idle time. Passes without a start are left out.
export function busyMs(passes) {
  const iv = [];
  for (const p of passes) if (p.start !== null && p.gpu !== null && p.gpu > 0) iv.push([p.start, p.start + p.gpu]);
  iv.sort((a, b) => a[0] - b[0]);
  let total = 0, lo = -Infinity, hi = -Infinity;
  for (const [a, b] of iv) {
    if (a > hi) { if (hi > lo) total += hi - lo; lo = a; hi = b; } else if (b > hi) hi = b;
  }
  if (hi > lo) total += hi - lo;
  return total;
}

export class GpuTiming {
  constructor(gpu) {
    this.gpu = gpu;
    this.supported = gpu.device.features.has('timestamp-query');
    this.split = false;
    this.scope = ''; // optional human-readable name; never required for coverage
    // appended to the Metal encoder label only (tools/profile.mjs: "@<pose>" while a pose's frames are timed,
    // "@-" outside them), so tools/gpu-counters.mjs's per-encoder times split by pose; pass names don't change
    this.labelTag = '';
    // Pass names whose draws and dispatches are dropped (tools/profile.mjs --knockout): the frame
    // interval without a pass's work names the pass that holds the frame back, when neither the
    // timestamps (whole submissions on Apple's tilers) nor Metal's trace (drops intervals) can
    this.knockout = null;
    // While an array: every pass begun appends { name, kind, frame, writes, reads } (texture ids): the textures
    // it renders to (its attachments), and the textures its bind groups hold or attachments it loads (a depth gate). gfx/profileCauses.js passDependants
    // turns that into "which later passes read what this one rendered": tools/profile.mjs --knockout knocks a
    // pass's dependants out with it, since a pass that clears its targets idles every pass reading them (the
    // world march's G-buffer gates world reflect and world shade: shaders/world/march.js).
    this.depLog = null;
    this.onPass = null;
    this.onFrame = null;
    this.passCount = 0;
    this.last = {};
    this.lastPasses = [];
    this.lastCoverage = null;
    this.lastFrame = -1;
    this.frameMs = null;
    this._enabled = false;
    this._asked = false;
    this._background = false;
    this._epoch = 0;
    this._parts = [];
    this._pendingFrames = new Set();
    this._idle = [];        // pools ready and free
    this._pools = null;     // every pool made (QUERY_POOLS), once timing first turns on
    this.onUnavailable = null;   // (message): the device couldn't make the query pools; timing is off for good
    // Listeners for every landed frame (addFrameListener), beside the one-owner onFrame:
    // the profiler samples on landing, so a frame nothing follows (a parked test's
    // renderOnce) is still sampled.
    this._frameListeners = new Set();
    // Listeners for every timed pass as it begins (addPassListener): its begin and end (BigInt ns) or its
    // error are set on it once its frame's timestamps land (the physics governor prices its stages so).
    this._passListeners = new Set();
    const commands = new WeakMap();
    this._framePool = null;   // the pool this frame's encoders take slots from
    // An encoder (or its command buffer) dropped without a submit gives its pool back its slot users.
    const dropped = typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry((record) => { if (!record.submitted) this._abandon(record); }) : null;
    const device = gpu.device;
    // Pipelines made on the device, ours and three's alike, counted at the device boundary
    // (no list of clients): the profiler marks a capture untrusted while any is compiling.
    this.pipelines = { created: 0, compiling: 0 };
    for (const method of ['createComputePipeline', 'createRenderPipeline', 'createComputePipelineAsync', 'createRenderPipelineAsync']) {
      if (typeof device[method] !== 'function') continue;
      const make = device[method].bind(device);
      const async = method.endsWith('Async');
      device[method] = (...args) => {
        this.pipelines.created++;
        if (!async) return make(...args);
        this.pipelines.compiling++;
        const done = () => { this.pipelines.compiling--; };
        const p = make(...args);
        p.then(done, done);
        return p;
      };
    }
    // texture identity for depLog: views map to their texture (createView on device textures), bind groups to
    // the textures they hold. Off the hot path: one WeakMap entry per view and per bind group with textures.
    const viewTexture = new WeakMap(), groupTextures = new WeakMap(), texIds = new WeakMap();
    let nextTex = 0;
    const texId = (t) => { let i = texIds.get(t); if (i === undefined) texIds.set(t, i = nextTex++); return i; };
    const texOf = (r) => viewTexture.get(r)
      ?? ((typeof GPUTexture !== 'undefined' && r instanceof GPUTexture) || (typeof GPUTextureView !== 'undefined' && r instanceof GPUTextureView) ? r : null);
    if (typeof device.createTexture === 'function') {
      const makeTexture = device.createTexture.bind(device);
      device.createTexture = (...args) => {
        const t = makeTexture(...args);
        const view = t?.createView?.bind(t);
        if (view) t.createView = (...a) => { const v = view(...a); viewTexture.set(v, t); return v; };
        return t;
      };
    }
    if (typeof device.createBindGroup === 'function') {
      const makeGroup = device.createBindGroup.bind(device);
      device.createBindGroup = (desc) => {
        const g = makeGroup(desc);
        const held = [];
        for (const e of desc?.entries ?? []) { const t = e && texOf(e.resource); if (t) held.push(t); }
        if (held.length) groupTextures.set(g, held);
        return g;
      };
    }
    const recordDeps = (pass, name, kind, descriptor) => {
      const entry = { name, kind, frame: gpu.frameNo, writes: [], reads: [] };
      // an attachment it loads (not clears) it also reads: a depth gate (early-z against an earlier pass's depth) is a read
      const read = (t) => { const id = texId(t); if (!entry.reads.includes(id)) entry.reads.push(id); };
      for (const a of descriptor.colorAttachments ?? []) {
        const t = a?.view && texOf(a.view);
        if (t) { entry.writes.push(texId(t)); if (a.loadOp === 'load') read(t); }
        const r = a?.resolveTarget && texOf(a.resolveTarget);
        if (r) entry.writes.push(texId(r));
      }
      const ds = descriptor.depthStencilAttachment, dt = ds?.view && texOf(ds.view);
      if (dt) {
        if (ds.depthLoadOp === 'load' || ds.stencilLoadOp === 'load' || ds.depthReadOnly || ds.stencilReadOnly) read(dt);
        if (!(ds.depthReadOnly && ds.stencilReadOnly)) entry.writes.push(texId(dt));
      }
      this.depLog.push(entry);
      const set = pass.setBindGroup?.bind(pass);
      if (set) pass.setBindGroup = (i, g, ...rest) => {
        for (const t of groupTextures.get(g) ?? []) read(t);
        return set(i, g, ...rest);
      };
    };
    const createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const enc = createEncoder(...args);
      let record = null;
      for (const [method, kind] of [['beginRenderPass', 'render'], ['beginComputePass', 'compute']]) {
        const begin = enc[method].bind(enc);
        // (the pass by the name the profiler reports, knocked out when it is asked to be)
        enc[method] = (descriptor = {}) => {
          const pass = hooked(descriptor);
          const name = this.scope || descriptor.label || `(unlabelled ${kind})`;
          if (this.depLog) recordDeps(pass, name, kind, descriptor);
          return this.knockout?.has(name) ? knockedOut(pass, kind) : pass;
        };
        const hooked = (descriptor) => {
          this.passCount++;
          if (!this.enabled) return begin(descriptor);
          if (!record) {
            record = { epoch: this._epoch, recordedAt: performance.now(), passes: [], pool: null, slots: [], submitted: false, abandoned: false, token: {} };
            dropped?.register(enc, record, record.token);
          }
          const name = this.scope || descriptor.label || `(unlabelled ${kind})`;
          // owner: set by a pass listener that claims the pass's time (the physics governor marks its stages'
          // passes, v2/host.js), carried to the landed frame so its busy time can be read without them
          const pass = { name, kind, phase: 'other', owner: null, epoch: this._epoch, error: null, index: null };
          this.onPass?.(pass);
          for (const fn of this._passListeners) fn(pass);
          record.passes.push(pass);
          // Do not overwrite another query owner or pretend an overflow is zero ms.
          if (descriptor.timestampWrites) pass.error = 'foreign timestamp owner';
          else if (record.epoch !== this._epoch) pass.error = 'capture changed during encoder';
          else if (!(record.pool ??= this._takeSlotPool(record))) pass.error = 'no query pool free';
          else if (record.pool.cursor >= MAX_TIMED_PASSES) pass.error = 'query capacity exceeded';
          else {
            pass.index = record.pool.cursor++;
            record.slots.push(pass.index);
            // (the label too: Metal's encoder then carries the profiler's name, three's `three:` scope
            // included, so tools/gpu-counters.mjs's per-encoder times map onto these passes by name)
            return begin({ ...descriptor, label: name + this.labelTag, timestampWrites: {
              querySet: record.pool.queries,
              beginningOfPassWriteIndex: pass.index * 2,
              endOfPassWriteIndex: pass.index * 2 + 1,
            } });
          }
          return begin({ ...descriptor, label: name + this.labelTag });
        };
      }
      const finish = enc.finish.bind(enc);
      enc.finish = (...rest) => {
        if (record?.slots.length) {
          // Resolve from a 256-byte-aligned slot (ResolveQuerySet's destination offset must be a
          // multiple of 256: RESOLVE_ALIGN_SLOTS) through this encoder's last slot, then copy only
          // its own slots to the staging buffer. Slots of other encoders in that span resolve too
          // and are never copied: each encoder's copy follows its own resolve in its own commands.
          const { pool, slots } = record;
          const first = Math.floor(Math.min(...slots) / RESOLVE_ALIGN_SLOTS) * RESOLVE_ALIGN_SLOTS;
          const end = Math.max(...slots) + 1;
          enc.resolveQuerySet(pool.queries, first * 2, (end - first) * 2, pool.resolve, first * 16);
          for (let i = 0; i < slots.length;) {
            let j = i + 1;
            while (j < slots.length && slots[j] === slots[j - 1] + 1) j++;
            enc.copyBufferToBuffer(pool.resolve, slots[i] * 16, pool.staging, slots[i] * 16, (j - i) * 16);
            i = j;
          }
        }
        const buffer = finish(...rest);
        if (record) {
          commands.set(buffer, record);
          if (dropped) { dropped.unregister(record.token); dropped.register(buffer, record, record.token); }
        }
        return buffer;
      };
      return enc;
    };
    const submit = gpu.queue.submit.bind(gpu.queue);
    gpu.queue.submit = (buffers) => {
      const list = Array.isArray(buffers) ? buffers : Array.from(buffers);
      const result = submit(list);
      for (const buffer of list) {
        const record = commands.get(buffer);
        if (!record) continue;
        commands.delete(buffer);
        dropped?.unregister(record.token);
        record.submitted = true;
        if (record.pool) { record.pool.submitted++; this._maybeRead(record.pool); }
        // Only map this submission's copies. The app's readback service can
        // also hold copies from encoders that have not been submitted yet.
        const part = this._read(record);
        if (record.passes.some(p => p.epoch === this._epoch)) this._parts.push(part);
      }
      return result;
    };
  }

  // On for the profiler and tools (`enabled = …`) or for the app's own frame time (`background`: automatic
  // resolution steers on each frame's GPU busy time, gfx/post.js AUTO_RES): either keeps timestamps on, and
  // turning one off leaves the other's running.
  get enabled() { return this._enabled; }
  set enabled(value) { this._asked = Boolean(value); this._apply(); }
  get background() { return this._background; }
  set background(value) { this._background = Boolean(value); this._apply(); }
  _apply() {
    const on = (this._asked || this._background) && this.supported;
    if (on === this._enabled) return;
    this._enabled = on;
    this._epoch++;
    this._parts = [];
    if (!on) return; // Keep completed results inspectable after stopping a capture.
    this._makePools();
    this.last = {};
    this.lastPasses = [];
    this.lastCoverage = null;
    this.lastFrame = -1;
    this.frameMs = null;
  }

  // The pools, each inside error scopes: one the device can't make (out of memory) turns
  // timing off instead of stopping graphics, and a pool is used only once its scopes came
  // back clean (a failed query set in a pass would be a validation error of its own).
  _makePools() {
    if (this._pools) return;
    const device = this.gpu.device, size = MAX_TIMED_PASSES * 16;
    this._pools = [];
    for (let i = 0; i < QUERY_POOLS; i++) {
      const scoped = typeof device.pushErrorScope === 'function';
      if (scoped) { device.pushErrorScope('out-of-memory'); device.pushErrorScope('validation'); }
      const pool = {
        queries: device.createQuerySet({ label: 'profile queries', type: 'timestamp', count: MAX_TIMED_PASSES * 2 }),
        // Keep scratch buffers out of the app's strong resource registry.
        // Abandoned encoders/command buffers must remain garbage-collectable.
        resolve: device.createBuffer({ label: 'profile resolve', size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
        staging: device.createBuffer({ label: 'profile readback', size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
      };
      this._pools.push(pool);
      if (!scoped) { this._idle.push(pool); continue; }   // (a device without error scopes: nothing to wait for)
      Promise.all([device.popErrorScope(), device.popErrorScope()]).then(([validation, memory]) => {
        const error = validation ?? memory;
        if (error) this._unavailable(error.message);
        else if (this.supported) this._idle.push(pool);
      }, (e) => this._unavailable(String(e?.message ?? e)));
    }
  }

  _unavailable(message) {
    if (!this.supported) return;
    this.supported = false;
    this.enabled = false;
    for (const p of this._idle.splice(0)) this._destroy(p);
    console.warn(`GPU timing unavailable: ${message}`);
    this.onUnavailable?.(message);
  }

  _destroy(pool) { pool.queries.destroy(); pool.resolve.destroy(); pool.staging.destroy(); }

  // This frame's pool, taken on its first timed pass (null: none free). An encoder keeps
  // the pool it took for all its passes, even past the frame's end.
  _takeSlotPool(record) {
    if (!this._framePool) {
      const pool = this._idle.pop();
      if (!pool) return null;
      pool.cursor = 0; pool.users = 0; pool.submitted = 0; pool.closed = false; pool.reading = false;
      pool.done = new Promise((resolve) => { pool.finish = resolve; });
      this._framePool = pool;
    }
    this._framePool.users++;
    return this._framePool;
  }

  _abandon(record) {
    if (record.abandoned || !record.pool) return;
    record.abandoned = true;
    record.pool.users--;
    this._maybeRead(record.pool);
  }

  // Read the pool once its frame has ended and every encoder that took a slot was submitted
  // (or dropped); every record's _read waits on it.
  _maybeRead(pool) {
    if (!pool.closed || pool.reading || pool.submitted < pool.users) return;
    pool.reading = true;
    const bytes = Math.max(1, pool.cursor) * 16;
    pool.staging.mapAsync(GPUMapMode.READ, 0, bytes).then(() => {
      const times = new BigUint64Array(pool.staging.getMappedRange(0, bytes).slice(0));
      pool.staging.unmap();
      return times;
    }, () => null).then((times) => {
      pool.finish(times);
      if (!this.gpu.lost && this.supported) this._idle.push(pool);
      else this._destroy(pool);
    });
  }

  async _read(record) {
    const { pool, passes } = record;
    const result = { passes, recordedAt: record.recordedAt };
    if (!pool) return result;
    const times = await pool.done;
    const elapsed = performance.now() - record.recordedAt;
    for (const pass of passes) {
      if (pass.index === null) continue;
      if (!times) { pass.error = 'timestamp readback failed'; continue; }
      pass.begin = times[pass.index * 2];
      pass.end = times[pass.index * 2 + 1];
      if (pass.end < pass.begin) pass.error = 'invalid timestamps';
      else if (Number(pass.end - pass.begin) / 1e6 > elapsed + 2) pass.error = 'timestamp duration exceeds capture wall time';
    }
    return result;
  }

  _endFrame(frameNo) {
    const pool = this._framePool;
    if (pool) { this._framePool = null; pool.closed = true; this._maybeRead(pool); }
    const parts = this._parts, epoch = this._epoch;
    this._parts = [];
    if (!parts.length) return;
    const done = Promise.all(parts).then((groups) => {
      if (epoch !== this._epoch) return;
      const records = groups.flatMap(g => g.passes).filter(p => p.epoch === epoch);
      const timed = records.filter(p => !p.error);
      const first = timed.reduce((v, p) => v === null || p.begin < v ? p.begin : v, null);
      const passes = records.map(p => ({
        name: p.name, kind: p.kind, phase: p.phase, owner: p.owner, error: p.error,
        start: p.error ? null : Number(p.begin - first) / 1e6,
        gpu: p.error ? null : Number(p.end - p.begin) / 1e6,
      }));
      const merged = {};
      for (const p of passes) if (p.gpu !== null) merged[p.name] = (merged[p.name] ?? 0) + p.gpu;
      const span = Math.max(0, ...passes.filter(p => p.gpu !== null).map(p => p.start + p.gpu));
      // Driver timestamp origins can jump between submissions (observed on
      // Metal). No GPU interval can exceed recording→readback wall time.
      // Allow 2 ms for clock precision; retain durations, reject fake gaps.
      const elapsed = performance.now() - Math.min(...groups.map(g => g.recordedAt));
      const timelineComplete = timed.length === records.length && span <= elapsed + 2;
      if (!timelineComplete) for (const p of passes) p.start = null;
      const coverage = {
        complete: timed.length === records.length,
        observed: records.length, timed: timed.length,
        missing: passes.filter(p => p.error).map(({ name, error }) => ({ name, error })),
        unlabelled: passes.filter(p => p.name.startsWith('(unlabelled')).length,
        timelineComplete,
        spanMs: timelineComplete ? span : null,
        busyMs: timelineComplete ? busyMs(passes) : null,
      };
      const frameMs = coverage.complete ? Object.values(merged).reduce((a, b) => a + b, 0) : null;
      if (frameNo >= this.lastFrame) {
        this.last = merged;
        this.lastPasses = passes;
        this.lastCoverage = coverage;
        this.lastFrame = frameNo;
        this.frameMs = frameMs;
      }
      const landed = { frame: frameNo, passes, coverage, gpu: frameMs };
      this.onFrame?.(landed);
      for (const fn of this._frameListeners) fn(landed);
    });
    this._pendingFrames.add(done);
    done.then(() => this._pendingFrames.delete(done), () => this._pendingFrames.delete(done));
    return done;
  }

  /** fn(frame) for every landed frame ({ frame, passes, coverage, gpu }); returns the unsubscribe. */
  /** Calls fn(pass) for each pass timed from now on; returns the remover. */
  addPassListener(fn) { this._passListeners.add(fn); return () => this._passListeners.delete(fn); }

  addFrameListener(fn) { this._frameListeners.add(fn); return () => this._frameListeners.delete(fn); }

  // Park the app before awaiting this to drain a bounded profiling capture.
  async settled() { await Promise.all([...this._pendingFrames]); }
}

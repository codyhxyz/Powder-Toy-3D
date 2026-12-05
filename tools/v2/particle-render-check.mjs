import test from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4, PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from 'three';
import { NativeParticles, nativeParticleView, validateNativeParticleSource } from '../../src/gfx/nativeParticles.js';
import { PARTICLE_BYTES, PARTICLE_WORDS, NativeParticleParams, nativeParticleWGSL, nativeParticlePipeline, nativeParticleArgsWGSL, MATTER_LOOK } from '../../src/shaders/v2/particleRender.js';
import { E } from '../../src/elements.js';
import { PHASE_HOT_BASE, PHASE_COLD_BASE, phaseTemperatureQ, PHASE_ROWS } from '../../src/v2/phase.js';

const near = (a,b,eps=1e-8) => assert.ok(Math.abs(a-b)<eps,`${a} != ${b}`);
const camera = () => { const c=new PerspectiveCamera(55,16/9,0.1,1000); c.coordinateSystem=WebGPUCoordinateSystem; c.position.set(0,0,10); c.updateProjectionMatrix(); c.updateMatrixWorld(); return c; };
const buffer = size => ({size,words:new Uint32Array(size/4),destroyed:0,destroy(){this.destroyed++;}});
function source() {
  const s={isIdle:false,disposed:false,particles:buffer(65536*48),control:buffer(16),isReady:true,
    attachDrawAdapter(a){this.drawAdapter=a;},get ready(){return Promise.resolve(this);},
    get renderState(){return {version:1,particleBytes:48,capacity:65536,position:'world cells',velocity:'m/s',particleIdOffset:12,
      coreOffsets:[28,32,36,40],bankOffset:44,liveCountOffset:0,particles:this.particles,control:this.control,ready:this.isReady&&!this.disposed};}};
  return s;
}
function gpu() {
  globalThis.GPUBufferUsage ??= {STORAGE:128,INDIRECT:256};
  const g={frame:{},_frameUniforms:{layout:{},group:{}},calls:[],buffers:[],pipes:[],flushes:0,
    layout:(_n,l)=>l,bindGroup:(l,entries)=>({l,entries}),createBuffer(d){const b=buffer(d.size);this.buffers.push(b);return b;},flush(){this.flushes++;},
    createTexture:(d)=>({...d,createView:()=>({texture:d.label})}),device:{createSampler:(d)=>({sampler:d?.label})},
    renderPipeline(d){const p={state:'ready',ready:Promise.resolve(),desc:d,draw(_rp,o){g.calls.push({kind:'draw',name:d.name,options:o,instances:o.indirect.buffer.words[1]});}};this.pipes.push(p);return p;},
    kernel(d){const p={state:'ready',ready:Promise.resolve(),desc:d,dispatch(frame,n,o){g.calls.push({kind:'count',frame,n,options:o});
      const [control,args]=o.bind[0].entries.map(e=>e.resource.buffer); args.words.set([6,control.words[0]>0?o.params.capacity:0,0,0]);}};this.pipes.push(p);return p;}};
  return g;
}
const setup = () => {const g=gpu(),s=source(),a=new NativeParticles(g,s);a.updateView(camera(),720,new Matrix4(),[0,0,0]);return {g,s,a};};

test('exact48B mixed-bit record offsets and particle-only payloads',()=>{
  assert.equal(PARTICLE_BYTES,48);assert.equal(PARTICLE_WORDS,12);
  const bytes=new ArrayBuffer(96),d=new DataView(bytes),w=new Uint32Array(bytes);
  [100.5,-12.25,37].forEach((v,i)=>d.setFloat32(i*4,v,true));d.setUint32(12,0xf1234567,true);
  [3,-4,5].forEach((v,i)=>d.setFloat32(16+i*4,v,true));d.setUint32(28,E.WATER|(1173<<8),true);
  d.setUint32(32,32768,true);d.setUint32(36,0x87654321,true);d.setUint32(40,0xfedcba98,true);d.setInt32(44,-711,true);
  assert.equal(w[3],0xf1234567);assert.equal(w[7]&255,E.WATER);assert.equal(w[8]&0xffffff,32768);assert.equal(d.getInt32(44,true),-711);
  assert.equal(w[12],0); // second record, not a 64B legacy stride
  d.setUint32(28,254|(512<<8),true);[0.25,0.5,1].forEach((v,i)=>d.setFloat32(32+i*4,v,true));
  assert.deepEqual([32,36,40].map(i=>d.getFloat32(i,true)),[0.25,0.5,1]);
  d.setUint32(28,255,true);d.setFloat32(36,2,true);assert.equal(d.getFloat32(36,true),2);
  assert.match(nativeParticleWGSL(),/struct Particle \{ positionId: vec4u, velocityCore: vec4u, payloadBank: vec4u \}/);
  assert.match(nativeParticleWGSL(true),/bitcast<vec3f>\(p.payloadBank.xyz\)/);
});

test('origin shifts cancel model translation, with no particle mutation',()=>{
  const c=camera(),position=new Vector3(103,5,-12),saved=position.clone();
  const project=(origin,matrix)=>position.clone().sub(new Vector3(...origin)).applyMatrix4(matrix).project(c);
  const old=new Matrix4().makeScale(0.3,0.3,0.3),shift=[96,0,-16];
  const moved=old.clone().multiply(new Matrix4().makeTranslation(...shift));
  const a=project([0,0,0],old),b=project(shift,moved);near(a.distanceTo(b),0);
  const view=nativeParticleView(c,720,moved,shift);
  const local=position.clone().sub(new Vector3(...view.origin));
  near(local.clone().applyMatrix4(moved).applyMatrix4(new Matrix4().fromArray(view.inverseModel)).distanceTo(local),0);
  assert.deepEqual(position,saved);assert.deepEqual(view.origin,shift);
  assert.match(nativeParticleWGSL(),/bitcast<vec3f>\(p.positionId.xyz\) - P.origin/);
});

test('equal-volume liquid amount, phase tags never become huge heat',()=>{
  for(const amount of [1/65536,0.125,0.5,1,1.33]) {
    const r=Math.cbrt(amount*3/(4*Math.PI));near(4*Math.PI*r**3/3,amount);
  }
  near(phaseTemperatureQ(E.WATER,1173)*0.25-273.25,20);
  near(phaseTemperatureQ(E.WATER,PHASE_HOT_BASE+123)*0.25-273.25,100);
  near(phaseTemperatureQ(E.WATER,PHASE_COLD_BASE+123)*0.25-273.25,0);
  near(PHASE_ROWS[E.ICE].hotQ*0.25-273.25,0);
  const wgsl=nativeParticleWGSL();assert.match(wgsl,/PHASE_TQ\[id\]/);assert.match(wgsl,/amount \* \(3.0 \/ \(4.0 \* 3.141592653589793\)\)/);
});

test('a piece\'s surface depth moves continuously, occludes by hit not billboard center',()=>{
  const c=camera(),depth=z=>new Vector3(0,0,z).project(c).z;
  const surface=(center,r)=>{const b=center-10;const d=b*b-(center-10)**2+r*r;return center+Math.sqrt(d);};
  const depths=[-2,-1,0,1,2].map(z=>depth(surface(z,0.62)));
  for(let i=1;i<depths.length;i++)assert.ok(depths[i]<depths[i-1]);
  assert.ok(depth(surface(0,0.62))<depth(0.3)); // front passes a mesh that center would fail
  assert.ok(depth(surface(0,0.62))>depth(0.8)); // mesh in front still wins
  assert.match(nativeParticleWGSL(),/@builtin\(frag_depth\)/);
  assert.match(nativeParticleWGSL(),/let hit = eye \+ direction \* bit\.t;/);
  assert.match(nativeParticleWGSL(true),/if \(hitClip.z < 0.0\)/);
  assert.equal(nativeParticlePipeline().depthStencil.depthWriteEnabled,true);
  assert.equal(nativeParticlePipeline('soft').depthStencil.depthWriteEnabled,false);
  assert.equal(nativeParticlePipeline(true).depthStencil.depthWriteEnabled,false);
});

// The speckled balls (2026-11-21): a packet was one ball of its volume and a see-through look a hashed
// coverage nothing resolved, so clear liquids flew as black dotted spheres. Neither may come back.
test('nothing is dithered: see-through looks blend in their own pass, the rest cover',()=>{
  const matter=nativeParticleWGSL(),rays=nativeParticleWGSL(true);
  for(const code of [matter,rays]) assert.doesNotMatch(code,/coverageHash|P\.sample|vec2u\(o\.position\.xy\)/);
  assert.equal('sample' in NativeParticleParams.fields || /sample: u32/.test(NativeParticleParams.wgsl),false);
  assert.match(NativeParticleParams.wgsl,/soft: u32/);
  // each look is drawn by one pass only (the vertex stage drops it from the other)
  assert.match(matter,/if \(softLook\(FU\.view, id\) != \(P\.soft != 0u\)\) \{ return o; \}/);
  assert.match(matter,/return rclass == 4u \|\| rclass == 5u;/,'material views: gas and fire blend');
  assert.match(matter,/if \(P\.soft != 0u\) \{ return puffFragment\(o, eye, direction\); \}/);
  assert.match(matter,/out\.color = vec4f\(max\(vec3f\(0\.0\), look\.color\) \* cover, cover\);/,'blocky views: premultiplied, never discarded by alpha');
  assert.equal(nativeParticlePipeline().fragment.targets[0].blend,undefined);
  assert.deepEqual(nativeParticlePipeline('soft').fragment.targets[0].blend,
    {color:{srcFactor:'one',dstFactor:'one-minus-src-alpha'},alpha:{srcFactor:'zero',dstFactor:'one'}});
  assert.deepEqual(nativeParticlePipeline(true).fragment.targets[0].blend.alpha,{srcFactor:'zero',dstFactor:'one'});
  assert.deepEqual(nativeParticlePipeline('rays'),nativeParticlePipeline(true));
});

// particleRender.js matterShapeWGSL, in JS: every piece lies inside the ball the quad is sized for.
test('a packet is pieces, not one ball: clods, shards and drops, each inside the quad\'s bound',()=>{
  const L=MATTER_LOOK,GRIT=0,DROP=1,SHARD=2;
  const bitSize=(shape,n)=>Math.cbrt((shape===GRIT?L.GRIT_FILL:1)/n);
  const bitAxes=(shape,s)=>shape===DROP?[1/Math.sqrt(s),1/Math.sqrt(s),s]:shape===SHARD?L.SHARD_AXES:L.GRIT_AXES;
  const bitSpread=(shape,s)=>shape===DROP?[L.DROP_SPREAD,L.DROP_SPREAD,L.DROP_SPREAD*s]:Array(3).fill(L.GRIT_SPREAD);
  const clumpBound=(shape,n,s)=>(n>1?Math.max(bitSpread(shape,s)[0],bitSpread(shape,s)[2]):0)+L.SIZE_MAX*bitSize(shape,n)*Math.max(...bitAxes(shape,s));
  let seed=12345;const rnd=()=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
  for(const shape of [GRIT,DROP,SHARD]) for(const s of shape===DROP?[1,1.4,L.DROP_STRETCH_MAX]:[1]) for(let n=1;n<=L.BITS;n++){
    const bound=clumpBound(shape,n,s),axes=bitAxes(shape,s),spread=bitSpread(shape,s);
    near(axes[0]*axes[1]*axes[2],1,1e-9); // unit volume: a piece keeps its share whatever its shape
    for(let i=0;i<n;i++) for(let k=0;k<64;k++){
      const u=[rnd()*2-1,rnd()*2-1,rnd()*2-1],l=Math.max(Math.hypot(...u),1);
      const c=i?u.map((x,j)=>x/l*spread[j]):[0,0,0];
      const reach=Math.hypot(...c)+L.SIZE_MAX*bitSize(shape,n)*Math.max(...axes);
      assert.ok(reach<=bound+1e-9,`shape ${shape} n ${n} stretch ${s}: ${reach} > ${bound}`);
      // a burst of drops is inside its hull too (clumpHit's early out): the spread's ellipsoid grown by the largest drop
      if(shape===DROP&&n>1){
        const most=axes.map(a=>L.SIZE_MAX*bitSize(shape,n)*a),fit=Math.max(most[0]/spread[0],most[2]/spread[2]),hull=spread.map(x=>x*(1+fit));
        // the drop's farthest point along a direction d (its support), in the hull's own units, for 8 directions
        for(let m=0;m<8;m++){
          const d=[rnd()*2-1,rnd()*2-1,rnd()*2-1],dl=Math.hypot(...d.map((x,j)=>x*hull[j]));
          const far=(c[0]*d[0]+c[1]*d[1]+c[2]*d[2]+Math.hypot(...d.map((x,j)=>x*most[j])))/dl;
          assert.ok(far<=1+1e-9,`drops n ${n} stretch ${s}: a drop reaches ${far} of its hull`);
        }
      }
    }
  }
  // drops and shards show the packet's whole volume; loose grit GRIT_FILL of it
  for(let n=1;n<=L.BITS;n++){near(n*bitSize(DROP,n)**3,1,1e-9);near(n*bitSize(GRIT,n)**3,L.GRIT_FILL,1e-9);}
  assert.ok(L.BITS>=2&&L.SIZE_MIN<1&&L.SIZE_MAX>1&&L.DROP_TINT>0&&L.DROP_TINT<1&&L.DROP_LENS>0&&L.DROP_LENS<=1);
  const matter=nativeParticleWGSL();
  assert.match(matter,/for \(var i = 0; i < n; i\+\+\)/);
  assert.match(matter,/n = clamp\(i32\(r0 \* P\.scale \* focal \* P\.viewport\.y \* 0\.5 \/ \(clip\.w \* BIT_LOD_PX\)\), 1, BITS\);/,'far packets show fewer pieces');
  // a close packet's cost: pixels off its ball leave before any piece is tried (near the eye its quad is the whole
  // screen), a piece's own ball before its ellipsoid, the clump's axes from the vertex stage, one probe fetch a pixel
  assert.match(matter,/if \(dot\(off, off\) >= o\.radius \* o\.radius\) \{ return miss; \}/);
  assert.match(matter,/let fit = max\(most\.x \/ spread\.x, most\.z \/ spread\.z\);\s+let hull = spread \* \(1\.0 \+ fit\);/);
  assert.match(matter,/if \(dot\(offBit, offBit\) >= reach \* reach\) \{ continue; \}/);
  assert.match(matter,/let frame = clumpFrame\(o, shape\);\s+o\.ex = frame\[0\]; o\.ez = frame\[2\];/);
  assert.equal(matter.match(/= particleProbeAt\(hit, gridNormal\)/g).length,1);
  assert.equal(matter.match(/clumpFrame\(/g).length,2,'defined, and called by the vertex stage alone');
  assert.match(matter,/o\.radius = r0 \* clumpBound\(shape, n, stretch\);/);
  // a drop is never black: its own lit colour by at least DROP_TINT, under what it mirrors
  assert.match(matter,/let own = max\(vec3f\(DROP_TINT\), vec3f\(1\.0\) - transmission\);/);
  assert.match(matter,/color = mix\(mix\(through, diffuse\*\(ambient\+light\), own\), mirror, fresnel\) \+ specular\*light;/);
});

test('the pixel\'s ray comes from the quad\'s corners: linear across the screen, the per-pixel unprojection\'s own',()=>{
  const wgsl=nativeParticleWGSL(),rays=nativeParticleWGSL(true);
  for(const code of [wgsl,rays]){
    assert.match(code,/@location\(14\) @interpolate\(linear\) ray: vec4f,/);
    assert.match(code,/return P\.inverseModel \* \(FU\.invViewProj \* vec4f\(position\.xy \/ position\.w, 1\.0, 1\.0\)\);/);
    assert.match(code,/let direction = normalize\(o\.ray\.xyz \/ o\.ray\.w - eye\);/);
    assert.equal(code.match(/o\.ray = cornerRay\(o\.position\);/g).length,2,'both quads: the billboard and the whole screen');
    assert.doesNotMatch(code,/farH/,'no unprojection at each pixel');
  }
  // the homogeneous far point is linear in the screen: its screen-space interpolation over a quad whose corners
  // lie at different depths is the unprojected pixel's (a tilted billboard, a jittered projection, a moved model)
  const c=camera(),w=720*16/9,h=720;
  const jitter=new Matrix4().makeTranslation(0.37/w,-0.21/h,0);
  const viewProj=jitter.multiply(c.projectionMatrix).multiply(c.matrixWorldInverse),invViewProj=viewProj.clone().invert();
  const inverseModel=new Matrix4().makeScale(0.3,0.3,0.3).setPosition(4,-2,7).invert();
  const cornerRay=p=>{const v=[p[0]/p[3],p[1]/p[3],1,1];
    const m=inverseModel.clone().multiply(invViewProj).elements;return [0,1,2,3].map(r=>m[r]*v[0]+m[4+r]*v[1]+m[8+r]*v[2]+m[12+r]*v[3]);};
  const clipOf=q=>{const e=viewProj.elements;return [0,1,2,3].map(r=>e[r]*q[0]+e[4+r]*q[1]+e[8+r]*q[2]+e[12+r]);};
  // a quad turned from the image plane (its corners' w differ)
  const corners=[[-1,-0.5,2],[1.2,-0.7,-1],[-0.8,1,3],[1,0.9,-2]].map(clipOf);
  assert.ok(Math.max(...corners.map(p=>p[3]))-Math.min(...corners.map(p=>p[3]))>1);
  const ndc=corners.map(p=>[p[0]/p[3],p[1]/p[3]]),ray=corners.map(cornerRay);
  const eye=new Vector3(0,0,10).applyMatrix4(inverseModel);
  for(const [a,b,g] of [[0.2,0.3,0.5],[0.7,0.1,0.2],[0.05,0.9,0.05]]){
    // screen-space (linear) weights of the first three corners
    const at=[0,1].map(k=>a*ndc[0][k]+b*ndc[1][k]+g*ndc[2][k]),r=[0,1,2,3].map(k=>a*ray[0][k]+b*ray[1][k]+g*ray[2][k]);
    const far=new Vector3(at[0],at[1],1).applyMatrix4(invViewProj).applyMatrix4(inverseModel);
    const want=far.clone().sub(eye).normalize(),got=new Vector3(r[0]/r[3],r[1]/r[3],r[2]/r[3]).sub(eye).normalize();
    near(want.dot(got),1,1e-12);
  }
});
test('zero GPU count produces zero instances, without CPU readback; idle records nothing',async()=>{
  const {g,s,a}=setup();await a.ready;
  assert.equal(a.prepareDraw(),true);assert.equal(a.draw({frame:g.frame},{width:1280,height:720}),true);
  assert.deepEqual(g.calls.filter(c=>c.kind==='draw').map(c=>c.name),['nativeParticleMatter','nativeParticleSoft','nativeParticleRays']);
  assert.deepEqual(g.calls.filter(c=>c.kind==='draw').map(c=>c.options.params.soft),[0,1,0]);
  assert.deepEqual(g.calls.filter(c=>c.kind==='draw').map(c=>c.instances),[0,0,0]);
  assert.match(nativeParticleArgsWGSL(),/select\(0u, P.capacity, control\[0\] > 0u\)/);
  s.control.words[0]=1;g.calls=[];a.prepareDraw();a.draw({frame:g.frame},{width:1280,height:720});
  assert.deepEqual(g.calls.filter(c=>c.kind==='draw').map(c=>c.instances),[65536,65536,65536]);
  // the soft pass still building: the rest draw without it
  a.softPipe.state='pending';g.calls=[];a.prepareDraw();assert.equal(a.draw({frame:g.frame},{width:1280,height:720}),true);
  assert.deepEqual(g.calls.filter(c=>c.kind==='draw').map(c=>c.name),['nativeParticleMatter','nativeParticleRays']);
  assert.equal(a.isReady,true);a.softPipe.state='ready';
  s.isIdle=true;g.calls=[];assert.equal(a.prepareDraw(),false);assert.equal(a.draw({frame:g.frame},{width:1,height:1}),false);assert.equal(g.calls.length,0);
  a.dispose();
});

test('draw readiness requires real source AND pipelines; no stale frame/old buffer draws',async()=>{
  const {g,s,a}=setup();assert.equal(a.isReady,true);s.isReady=false;assert.equal(a.isReady,false);
  await assert.rejects(a.ready,/not ready/);s.isReady=true;g.pipes[0].state='building';assert.equal(a.isReady,false);
  g.pipes[0].state='ready';await a.ready;
  assert.equal(a.draw({frame:g.frame},{width:1,height:1}),false);a.prepareDraw();
  assert.equal(a.draw({frame:{}},{width:1,height:1}),false);
  const old=s.particles;s.particles=buffer(65536*48);assert.equal(a.draw({frame:g.frame},{width:1,height:1}),false);
  a.prepareDraw();assert.equal(a.draw({frame:g.frame},{width:1,height:1}),true);assert.equal(a.boundParticles,s.particles);assert.equal(old.destroyed,0);
  a.updateView(camera(),720,new Matrix4(),[4,0,0]);assert.equal(a.draw({frame:g.frame},{width:1,height:1}),false);a.dispose();
});

test('detach/dispose owns only16B args, never physics or shared uniforms, and is idempotent',()=>{
  const {g,s,a}=setup();assert.equal(s.drawAdapter,a);const second=source();
  a.attachSource(second);assert.equal(s.drawAdapter,null);assert.equal(second.drawAdapter,a);
  a.prepareDraw();a.dispose();a.dispose();assert.equal(second.drawAdapter,null);assert.equal(a.isReady,false);
  assert.equal(g.buffers.length,1);assert.equal(g.buffers[0].size,16);assert.equal(g.buffers[0].destroyed,1);assert.equal(g.flushes,1);
  for(const s0 of [s,second]){assert.equal(s0.particles.destroyed,0);assert.equal(s0.control.destroyed,0);}
  assert.throws(()=>a.attachSource(s),/disposed/);
});

test('ABI/viewport guards and params fit one256B ring slot',()=>{
  const s=source();validateNativeParticleSource(s.renderState);
  for(const change of [{particleBytes:64},{position:'grid cells'},{bankOffset:40},{capacity:65537},{liveCountOffset:4}])
    assert.throws(()=>validateNativeParticleSource({...s.renderState,...change}),/ABI/);
  assert.throws(()=>validateNativeParticleSource({...s.renderState,particles:buffer(48)}),/too small/);
  assert.throws(()=>nativeParticleView(camera(),0,null),/height/);
  assert.throws(()=>nativeParticleView(camera(),1,new Matrix4().makeScale(0,0,0)),/matrix/);
  assert.throws(()=>nativeParticleView(camera(),1,null,[NaN,0,0]),/coordinates/);
  assert.throws(()=>nativeParticleView(camera(),1,null,[0,0,0],-1),/lag/);
  assert.ok(NativeParticleParams.size<=256);
});

import { emitNativeRay, isRayShape, emitHeldNativeRays, releaseHeldNativeRays } from './v2/tools.js';
import { nativeHostSteps, nativeHostTick, nativeReadiness, viewStepClock, frameTicks, legacyStepHooks, brushPace, createPhysicsGovernor, HOST_HZ, LEGACY_STEPS_PER_TICK } from './v2/host.js';
// The game (docs/webgpu.md J1 U8): the settings, the grid and its scene, the
// UI and input, and the frame loop, on one WebGPU device (src/gpu, B1).
//
// A presented frame (B3, F1; post.render's hooks, gfx/post.js): E1's work
// first (the brush, the steps), then FrameUniforms, the derived passes, the
// shadow map and the picks; three.js's opaque meshes if it has any (Sync log
// S1); our scene pass (the floor grid, the volume, the box's edges, the
// brush); three's transparent meshes and the rays' sprites; post; the canvas.
// In box mode three has nothing to draw, so a frame is one command buffer.
// Every pipeline builds asynchronously (B5): the boot waits for the ones the
// session draws with (warm from the start menu, src/preload.js), and a view
// switched to for the first time builds then, drawing without the volume
// meanwhile. A settled scene schedules no animation frames at all (deep idle,
// F7): the frame loop stops and input, a resize, a setting or a landed read
// starts it again.
//
// What hooks into the game (the world, first person, rays, lightning, signs,
// multiplayer, the meshes, whitewater, decoration, the console, saves)
// is wired in src/wire/*.js, one module per subsystem (J3). A wire whose
// unit hasn't ported it to WebGPU yet isn't called, and what it serves is
// greyed out (its tools, the first-person camera, Save, the World maps).
import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import './ui/styles.css';
import { createGpu } from './gpu/device.js';
import { createPresenter } from './gpu/present.js';
import { createThreeRenderer, useWebGPUCamera } from './gpu/three.js';
import { Simulation, GI_BLEND } from './sim.js';
import { seedWaveDemo } from './world/waveDemo.js';
import { Derived } from './derived.js';
import { createVolume, detailKey } from './gfx/volume.js';
import { createWorldView } from './gfx/worldView.js';
import { createBlocks } from './gfx/blocks.js';
import { viewShadows } from './shaders/render.js';
import { createOverlays, FLOOR_SPAN, FLOOR_Y } from './gfx/overlays.js';
import { sceneEdgeSea, boxEdgeSea, edgeSeaParams } from './gfx/edgeSea.js';
import { ELEMENTS, E, TOOLS, toolById, isBuild, isSpawnerTool, isGearTool, LIGHTNING_TOOL, PROP_TOOL, wandPresetForTool, isDecoTool } from './elements.js';
import { rayKindOfTool, RAY_KIND } from './rays.js';
import { propIndex, parseProp, runFill, oneShotRate, FILL_AIR, FLOOD_MAX_CELLS, boxFromCorners, boxShellThickness, lineRadius,
  nextBuilderMode, builderPress, previewBuilder, builderBox, builderPlanePoint, builderExtrudeGuide, builderExtrudeDepth } from './editing.js';
import { SPAWNER, feetOnHit } from './spawners.js';
import { HAND_REACH } from './pov/constants.js';
import { builderNote } from './pov/hud.js';
import { faceNormal } from './pov/grid.js';
import { buildPreset, ARENA_PRESETS, freshPresetKey } from './presets.js';
import { enterAuthoredMap } from './lab/entry.js';
import { decodeScenePlaques } from './lab/scenePlaques.js';
import { preservationManifest } from './lab/preservation/index.js';
import { destroyableCityManifest } from './scenes/destroyableCity.js';
import { nuclearReactorManifest } from './scenes/nuclearReactor.js';
import { nuclearBunkerManifest } from './scenes/nuclearBunker.js';
import { volcanoTownManifest } from './scenes/volcanoTown.js';
import { DAM_VALLEY_BANNERS, shrineAltars } from './arenas/damValley.js';
import { sceneByKey } from './world/scenes/index.js';
import { WORLD_SIZE } from './shaders/farShared.js';
import { createBrushCursor } from './brush.js';
import { bindBrushEraseClick } from './brushInput.js';
import { createCameraRig, bindCameraMouse } from './camera.js';
import { createMeshCut } from './gfx/meshCut.js';
import { createMeshFrames } from './gfx/meshFrames.js';
import { createBrand, createToolbar } from './ui/topbar.js';
import { cutawayParams, newCutaway } from './cutaway.js';
import { createCheckpoint } from './checkpoint.js';
import { createDock } from './ui/dock.js';
import { createCard } from './ui/card.js';
import { createElementInspector } from './lab/inspector.js';
import { createSettings } from './ui/settings.js';
import { createShaderPicker } from './ui/shaders.js';
import { createHud, createHelp } from './ui/hud.js';
import { createScoreboard } from './ui/scoreboard.js';
import { h, inkFor, luminance } from './ui/dom.js';
import { gfx, gfxUniforms, updateGfxUniforms, writeFrameUniforms, frameUniformValues, frameUniformsOf } from './gfx/uniforms.js';
import { cloudShift } from './shaders/gfx/clouds.js';
import { DETAIL, settingKey, detailDefaults, detailRows, detailDefines, normalizeDetail } from './gfx/detail.js';
import { createColdShaderGuard } from './gfx/coldShader.js';
import { createGpuLossTracker, failureKind, lossDetails, recordFrameError, lastFrameError } from './gfx/gpuLoss.js';
import { createSlowViewLog } from './gfx/slowViews.js';
import { createPost, createAutoResolution, UPSCALE, UPSCALE_FLOOR } from './gfx/post.js';
import { canPostFrame } from './gfx/postFrames.js';
import { sprintBlurStep } from './gfx/sprintBlur.js';
import { createPresentation } from './gfx/presentation.js';
import { inverseRay, rayPoint, planeRoots, warp } from './gfx/presentationMath.js';
import { povEvents } from './pov/events.js';
import { createPacer, settleFrames, createViewKey, createFrameLoop, createCapCheck, CAP_IDLE_MS, MAX_FPS, settleParkedView } from './gfx/pacing.js';
import { createViewSettings, bindViewInputWake, brushKey } from './gfx/viewInputs.js';
import { CHANNELS, MEDIA } from './gfx/materials.js';
import { DAY, dayPhase, phaseSteps, keyLight } from './gfx/daylight.js';
import { createProfiler } from './gfx/profiler.js';
import { buildReport as buildProfileReport, formatReport as formatProfileReport } from './gfx/profileReport.js';
import { attachCostView } from './gfx/costView.js';
import { PHYS } from './physics.js';
import { createProfilerPanel } from './ui/profiler.js';
import { POV_FOV, POV_FOV_RANGE, SENSITIVITY_RANGE } from './pov/camera.js';
import { inventory } from './pov/tools/inventory.js';
import { gearByKey, SLOTS } from './pov/tools/catalog.js';
import { finishSignIn, account, accountsEnabled } from './account.js';
import { GENDERS, genderOf, bodiesFor } from './pov/character.js';
import { accountSection } from './ui/account-section.js';
import { launch, mark, physicsEngine } from './launch.js';
import { createLoadWatch } from './loadWatch.js';
import { HOMES as VILLAGE_HOMES, FLOOR as VILLAGE_FLOOR, HOME_Z as VILLAGE_Z, HOME_ENTRY } from './pov/village/state.js';
import { withCityBusFocus } from './pov/village/bus.js';
import { MAPS, mapByKey, mapOf, sizeTag, WORLD_DIMS, resolveMode, modeByKey, viewPreviewUrl } from './maps.js';
import { kindOf, kindOfMap } from './mapKind.js';
import { SIM_MODE_DEFAULTS, simModeRows, applySimModes, sanitizeModes, modeToast, nextMode } from './simModes.js';
import { KEYS, is, label } from './keys.js';
import { VIEWS, viewKey as viewKeyOf, isMaterialView, viewForMode, THUMB_SIZE } from './views.js';
import { createReadyVolumeView } from './gfx/readyVolumeView.js';
import { WIRES, wireNamed } from './wire/index.js';
import { createFrameWires } from './wire/frameWires.js';
import { offline as OFFLINE } from './wire/mp.js';
import weatherWire, { weather } from './wire/weather.js';
import { weatherSection } from './ui/weather.js';

const SIZES = { '64': [64, 64, 64], '96': [96, 96, 96], '128': [128, 128, 128], wide: [160, 96, 160],
  valley: ARENA_PRESETS.damValley.size };
// Authored fixed-size presets switch to their grid; ordinary box scenes
// switch back. Their grids aren't in the Grid size row.
const FIXED_PRESET_GRID = { damValley: 'valley', preservationLab: 'valley', labStudies: 'valley', destroyableCity: 'valley', nuclearReactor: 'valley', nuclearBunker: 'valley', volcanoTown: 'valley' };
const PRESET_PLAQUES = new Map([
  ['preservationLab', preservationManifest],
  ['destroyableCity', destroyableCityManifest],
  ['nuclearReactor', nuclearReactorManifest],
  ['nuclearBunker', nuclearBunkerManifest],
  ['volcanoTown', volcanoTownManifest],
]);
const FIXED_PRESET_GRIDS = new Set(Object.values(FIXED_PRESET_GRID));
// an arena's team banners (arenas/markers.js), by preset
const ARENA_BANNERS = { damValley: DAM_VALLEY_BANNERS };
// Massive worlds (docs/scaling.md D11): a world scene (world/scenes,
// settings.scene: the island by default), `size` cells, simulated and drawn
// through a window of `win` cells that follows the focus (the POV body, else
// the orbit target). The Grid size row's World. A scene with a size of its own
// (the giant volcano's taller world) gets a window as tall as it (worldOf).
const WORLDS = { world: { win: [128, 128, 128], size: WORLD_SIZE } };
// the world and window a WORLDS entry holds with scene s: the window spans the world's height
const worldOf = (w, s) => (s.size ? { size: s.size, win: [w.win[0], s.size[1], w.win[2]] } : w);
const SIGN_TOOL = -5;
const SPAWNER_KIND = { [-6]: SPAWNER.ENEMY, [-7]: SPAWNER.PLAYER, [-20]: SPAWNER.JEEP, [-21]: SPAWNER.HOVERBIKE, [-22]: SPAWNER.BOAT,
  [-30]: SPAWNER.GUNNER, [-31]: SPAWNER.WORM, [-32]: SPAWNER.GIANT_WORM };   // the Spawners tools' kinds
const SPAWNER_SET = { [SPAWNER.PLAYER]: `Player spawn set: ${label(KEYS.firstPerson)} drops you in here` };
// the lab's own enemy spawner: its open south floor, as shares of the grid (the old lab NPC's arena)
const LAB_ENEMY_AT = [0.555, 0.86];

// ---------------------------------------------------------------- the subsystems' wiring (src/wire)
// The wires whose units have landed: their hooks run (src/wire/index.js).
const live = WIRES.filter((w) => w.ready);
// A subsystem's wire if it is ready, else null.
const wire = (name) => (wireNamed(name)?.ready ? wireNamed(name) : null);
// What a subsystem that isn't ported yet says when asked for (its tool, its
// button, its map): 'World maps: not in this WebGPU version yet'.
const notYet = (what) => `${what}: not in this WebGPU version yet`;
// The subsystem a tool needs (src/wire), or null for the brush's own.
function toolWire(id) {
  if (id === LIGHTNING_TOOL) return 'lightning';
  if (id === SIGN_TOOL) return 'signs';
  if (isSpawnerTool(id) || isBuild(id)) return 'mesh';
  if (isDecoTool(id)) return 'deco';
  if (rayKindOfTool(id) !== RAY_KIND.NONE) return 'rays';
  if (wandPresetForTool(id) || isGearTool(id)) return 'pov';
  return null;
}

// ---------------------------------------------------------------- settings
// the box the Scene row goes back to from World, and phones' grid
const BOX_DEFAULT = '128';
const DEFAULTS = {
  size: 'world', preset: 'lab', scene: 'island',
  tool: E.SAND, radius: 5, shape: 0, rate: 1, replace: false,
  // TPT's specific delete and replace target (not kept between visits, as TPT's
  // aren't), and its Property tool's last property and value (kept, as TPT's prefs)
  specificDelete: false, replaceTarget: -1, propField: 'temp', propText: '',
  steps: 4, gravity: 0.025, paused: false,
  // spawnBar: the god view's element bar is showing (ui/dock.js; TPT's is always there);
  // dockCollapsed: whether the menu in use is hidden right now, kept by the dock
  view: 0, camSpeed: 1, upscale: 'quality', spawnBar: true, dockCollapsed: false,
  gender: 'male', character: 'real', villageCharacter: 'boy', povFov: POV_FOV, sensitivity: 1, viewBobbing: true, sprintMode: 'hold',
  sprintBlur: true, sprintMusic: true,
  nearGI: true, glowLights: true, caustics: true, reflections: true, bending: true,
  ...detailDefaults(),
  profiler: false,
};
// Phones and tablets (touch-first, no hover) start on the plain look: no extra
// lighting passes, no close-up detail, and the cheapest upscaling. They start
// on the Island like everyone else (user request, 2026-10-22: maps.js
// MOBILE_MAP). Only the defaults change; anything the player picks in
// Settings still sticks.
const MOBILE = matchMedia('(hover: none) and (pointer: coarse)').matches;
const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)');
REDUCED_MOTION.addEventListener('change', () => wakeLoop());
const MOBILE_DEFAULTS = {
  nearGI: false, glowLights: false, caustics: false, reflections: false, bending: false, upscale: 'performance',
  ...Object.fromEntries(DETAIL.map((f) => [settingKey(f), false])),
};
if (MOBILE) Object.assign(DEFAULTS, MOBILE_DEFAULTS);
// Saved settings keep every key, so a changed default would never reach anyone
// who has played before. Each entry here is one such change, applied once to
// settings saved before it (the store's REV_KEY counts the ones applied).
const DEFAULT_CHANGES = [
  MOBILE ? MOBILE_DEFAULTS : {},   // 1: phones start on the plain look
  { size: DEFAULTS.size },         // 2: World by default (phones too since 2026-10-22, for new players)
];
const REV_KEY = 'rev';
const LEGACY_MOBILE_KEY = 'mobileLite';   // rev 1's flag before REV_KEY
const PERSIST = ['size', 'preset', 'scene', 'tool', 'radius', 'shape', 'rate', 'replace', 'propField', 'propText', 'steps', 'gravity', 'view',
  'camSpeed', 'upscale', 'spawnBar', 'gender', 'character', 'villageCharacter', 'povFov', 'sensitivity', 'viewBobbing', 'sprintMode', 'sprintBlur', 'sprintMusic',
  'detailPinned', 'nearGI', 'glowLights', 'caustics', 'reflections', 'bending', ...DETAIL.map(settingKey), 'profiler'];
const STORE = 'powder-toy-3d:settings';
// Fixed look: glow is heat-driven light (×uLightGain); smoothing, TAA, bloom and
// exposure keep their defaults in gfx/uniforms.js and gfx/post.js.
const GLOW_GAIN = 1.6;

// The frame loop (gfx/pacing.js createFrameLoop): it stops when a frame
// finds nothing to do (deep idle, F7) and anything that changes what the view
// shows wakes it.
let loop = null;
function wakeLoop() { loop?.wake(); }
// A setting that changes wakes a sleeping frame loop: the drawer's rows, the
// dock and tools all write through here.
const settings = new Proxy({ ...DEFAULTS }, {
  set(t, k, v) {
    const changed = t[k] !== v;
    t[k] = v;
    if (changed) wakeLoop();
    return true;
  },
});
Object.assign(settings, SIM_MODE_DEFAULTS);   // world options (simModes.js): not remembered, a fresh scene starts them over
try {
  // only keys still in use: values of removed settings must not linger
  const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
  for (const k of PERSIST) if (k in saved) settings[k] = saved[k];
  const rev = saved[REV_KEY] ?? (saved[LEGACY_MOBILE_KEY] ? 1 : 0);
  for (const change of DEFAULT_CHANGES.slice(rev)) Object.assign(settings, change);
  if (!VIEWS.some((v) => v.id === settings.view)) settings.view = DEFAULTS.view;   // a removed view (Test, id 7, 2026-10-23)
} catch { /* storage unavailable */ }
normalizeDetail(settings);   // (a saved mix of the old per-feature switches: the nearest level)
const params = new URLSearchParams(location.search);
// ?shot=<name>: a shot of the side-by-side sheet (src/shot.js), its scene's parameters set here, played once booted
const shotLink = params.has('shot') ? await import('./shot.js') : null;
const linkShot = shotLink?.shotParams(params) ?? null;
// Explicit opt-in only: visual tests also use automation, so never infer this
// from navigator.webdriver. tools/browser.mjs supplies the same flag before boot.
const testMode = params.get('test') ?? window.__TPT_TEST_MODE__;
if (testMode != null && !['manual', 'preview', 'ui', 'visual'].includes(testMode)) throw new Error(`Unknown test mode: ${testMode}`);
let testParked = testMode === 'manual';
// ?truth=1: the reference picture the look is judged against (research/detail-loss, tools/look-score.py): on a
// big map the world march draws the whole world at full detail instead of keeping to physics' window and
// leaving the rest to the far view (marchBoxed). Test only, not persisted; the run's settings carry the rest
// (native resolution, Detail Full: tools/profile.mjs --truth)
const truthView = params.get('truth') === '1';
const PREVIEW_HZ = 10;
const knownSize = (s) => s in SIZES || s in WORLDS;
if (knownSize(params.get('size'))) settings.size = params.get('size');
if (params.get('preset')) settings.preset = params.get('preset');
if (params.get('scene')) settings.scene = params.get('scene');
settings.scene = sceneByKey(settings.scene).key;   // (a scene no longer listed: the island)
// ?view=plain (or a view's id): the view to boot in. The test tools boot the
// plain view, the cheapest to build (docs/webgpu.md B5, I1).
const viewParam = params.get('view');
const linkedView = VIEWS.find((v) => v.key === viewParam || String(v.id) === viewParam);
if (linkedView) settings.view = linkedView.id;
// ?win=<x>[,<y>,<z>]: a world window of another size, for the test tools
// (docs/webgpu.md G1: container tests run world scenes 64 wide), applied by
// build() before the window's Simulation is made (worldModeOf). x and z are
// whole supertiles (WIN_ALIGN), z defaulting to x. y only where the scene's
// world allows: a window always spans its world's height (world/window.js),
// so a y other than that height is ignored, with a warning.
const WIN_ALIGN = 16;   // cells: world/window.js WIN_STEP, whole supertiles along x and z
const winParam = params.get('win')?.split(',').map(Number);
let winSize = winParam?.every((n) => Number.isInteger(n) && n > 0)
  ? [winParam[0], winParam.length > 1 ? winParam[1] : null, winParam[2] ?? winParam[0]] : null;
if (winSize && (winSize[0] % WIN_ALIGN || winSize[2] % WIN_ALIGN)) {
  console.warn(`?win=${params.get('win')}: a window's x and z are multiples of ${WIN_ALIGN}; ignored`);
  winSize = null;
}
// World mode's world and window for WORLDS size `size` with scene `scene` (a key): ?win='s window, if any
function worldModeOf(size, scene) {
  const w = worldOf(WORLDS[size], sceneByKey(scene));
  if (!winSize) return w;
  if (winSize[1] !== null && winSize[1] !== w.win[1]) console.warn(`?win=: a window spans its world's height, ${w.win[1]} here; y ${winSize[1]} ignored`);
  return { ...w, win: [winSize[0], w.win[1], winSize[2]] };
}
// Why the device can't hold a grid of `dims` cells (B2: both copies of the state in one binding), or null if it can.
const gridRefusal = (dims) => gpu.fitsReason({ nx: dims[0], ny: dims[1], nz: dims[2] });
// the Island scene's world seed (world/generator.js), and World's; its default world without one
// (a loaded save sets it to the save's: saves/game.js)
let worldSeed = params.has('seed') ? Number(params.get('seed')) >>> 0 : undefined;
if (!knownSize(settings.size)) settings.size = DEFAULTS.size;
// the box size the Scene row goes back to from World
let boxSize = settings.size in SIZES && !FIXED_PRESET_GRIDS.has(settings.size) ? settings.size : BOX_DEFAULT;
// a scene named in the URL is a box scene (World has its own), as in the Scene row
if (params.get('preset') && !params.get('size') && settings.size in WORLDS) settings.size = boxSize;
// an arena named in the URL brings its grid
if (params.get('preset') in FIXED_PRESET_GRID && !params.get('size')) settings.size = FIXED_PRESET_GRID[params.get('preset')];
// a map (maps.js): the start menu's pick (src/main.js), or ?map= — its scene at its own size
const bootMap = mapByKey(params.get('map') ?? launch.map);
if (bootMap) useMap(bootMap);
// the gamemode playing (maps.js GAMEMODES): the start menu's pick, or ?mode= with ?map=; Sandbox otherwise.
// Set from the first frame: Noita's wands-only toolbelt reads it (pov gamemode). modeEpoch: a later
// map or mode takes over a mode still starting (startMode)
let selectedMode = bootMap ? resolveMode(bootMap, launch.mode ?? params.get('mode') ?? 'sandbox').key : 'sandbox', modeEpoch = 0;
// Launch defaults supersede a saved shader, not an explicit URL or a later picker change.
if (!linkedView) settings.view = viewForMode(modeByKey(selectedMode), settings.view, mapOf(settings));
if (!toolById(settings.tool)) settings.tool = DEFAULTS.tool;
if (propIndex(settings.propField) < 0) settings.propField = DEFAULTS.propField;
if (!VIEWS.some((v) => v.id === settings.view)) settings.view = 0;
// (a saved 'wizard', the Castle Crashers body that was the default, falls back to it too)
if (!['real', 'woman', 'stick'].includes(settings.character)) settings.character = DEFAULTS.character;
if (!['boy', 'girl'].includes(settings.villageCharacter)) settings.villageCharacter = DEFAULTS.villageCharacter;
// The gender is what's remembered (pov/character.js): settings saved before it take it from the body,
// and the bodies follow it, so Animal Crossing's boy or girl matches the wizard.
if (!GENDERS.includes(settings.gender)) settings.gender = genderOf(settings.character);
Object.assign(settings, bodiesFor(settings.gender, settings.character));
settings.paused = params.get('paused') === '1' || testMode === 'manual' || testMode === 'ui';
// ?profile=1: the profiler on, as Settings → Developer → Profiler (docs/profiler.md), not saved:
// the next plain visit keeps the stored choice (save() writes that, until the toggle is used)
const profileParam = params.get('profile') === '1';
let storedProfiler = settings.profiler;
if (profileParam) settings.profiler = true;
// Physics V2 is the only engine (launch.js physicsEngine). Worlds/POV use explicit readiness while its
// pipelines build. Multiplayer guests are deliberately render-only: a guest's owner holds the host's frames.
const physicsMode = physicsEngine();
  let ctx; // Readiness also runs during picker construction, before wires attach.
async function loadNativePhysics() {
  const [physics, contact, dynamics] = await Promise.all([import('./v2/physics.js'), import('./shaders/v2/contact.js'), import('./v2/dynamics.js')]);
  return { ...physics, options: { contactWGSL: contact.contactWGSL, Dynamics: dynamics.NativeDynamics } };
}
const V2mod = await loadNativePhysics();
let physicsV2 = null;    // the authoritative native host (a guest's holds the host's frames and never ticks: net/codec.js)
let nativeRayStroke = null;
let v2Running = false;   // the owner was activated for this grid's ticks

let saveTimer = 0;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(STORE, JSON.stringify({ ...Object.fromEntries(PERSIST.map((k) => [k, k === 'profiler' && profileParam ? storedProfiler : settings[k]])),
      [REV_KEY]: DEFAULT_CHANGES.length })); } catch { /* storage unavailable */ }
  }, 300);
}

// ---------------------------------------------------------------- the device, three.js and the canvas
// The device: the one the start menu made while it was up (src/preload.js),
// else one now. A refused device is the WebGPU error page's case, not a bug
// in here: main.js tells them apart by launch.deviceError (G5).
let gpu;
if (launch.startupError) throw launch.startupError;
try {
  gpu = await (launch.gpu ??= createGpu({ adapter: launch.adapter ?? undefined, label: 'tpt3d' }));
  if (launch.startupError) { gpu.fail(launch.startupError); throw launch.startupError; }
  // The menu's device lost (or stopped) while the menu was up: the GPU
  // process restarted, a phone put the tab away. Nothing of the game lived on
  // it yet (B9's "no restore" is about the state on the GPU, which starts
  // here), so the game starts on a new one, on a new adapter: an adapter
  // makes one device.
  if (gpu.lost || gpu.failure) {
    if (launch.startupError) throw launch.startupError;
    gpu.destroy();
    gpu = await (launch.gpu = createGpu({ label: 'tpt3d' }));
    if (launch.startupError) { gpu.fail(launch.startupError); throw launch.startupError; }
  }
} catch (err) {
  launch.deviceError = err;
  throw err;
}
// The canvas is ours: three.js sizes it and renders only into render targets,
// and post's canvas pass presents (docs/webgpu.md W7, F7). It is opaque (the
// composite draws the page's sky), with neither MSAA nor a depth buffer: TAA
// antialiases upstream.
const canvas = document.createElement('canvas');
document.getElementById('app').appendChild(canvas);
const presenter = createPresenter(gpu, canvas);
const renderer = await createThreeRenderer(gpu, canvas, { hdr: presenter.hdr });
if (launch.startupError) { gpu.fail(launch.startupError); throw launch.startupError; }
// The canvas matches the screen's pixels (up to RETINA_MAX), so the browser no
// longer stretches a CSS-sized picture 2× on a Retina display. The Upscaling
// presets are shares of these real pixels, as AMD FSR 2 defines its modes
// (gfx/post.js UPSCALE): Off renders every one of them. Phones stay at 1
// (their GPUs pay for every output pixel of post).
// Post and TAAU work at the screen's pixels only while the preset draws the
// scene with more pixels than the page has (Off, Quality and Balanced on
// Retina). Fast works at the page's size (pixelRatio 1): at the Retina size
// post costs ~2 ms more, TAAU ~1.2 of it (three:TAAU 1.58 ms at 3024×1890
// against 0.41 at 1512×945, Metal, M5, 2026-10-26; post 14.1 against 3.8 ms
// on 2026-10-13, before TAAU's ping-pong history), and the canvas pass takes that frame up to
// the Retina canvas with FSR 1's EASU and RCAS (gfx/post.js settings.present),
// as FSR 1 upscales a frame, instead of the browser stretching a page-sized
// canvas 2× bilinearly. Auto resolution still works under it
// (post.settings.adaptive) from the same floor of the screen.
const RETINA_MAX = 2;
const DEVICE_RATIO = MOBILE ? 1 : Math.min(devicePixelRatio, RETINA_MAX);
const presetOf = () => UPSCALE[settings.upscale] ?? UPSCALE.native;
const outputRatio = () => (presetOf() * DEVICE_RATIO > 1 ? DEVICE_RATIO : 1);
// post's pixels per CSS pixel; the canvas is always DEVICE_RATIO's
let pixelRatio = outputRatio();
renderer.setPixelRatio(DEVICE_RATIO);
renderer.setSize(innerWidth, innerHeight);
// Post's size follows the Upscaling preset (Settings), however it was set: at a
// frame's start, before it draws anything (tick), as the resize does between frames.
function applyOutputRatio() {
  if (outputRatio() === pixelRatio) return;
  pixelRatio = outputRatio();
  post.settings.present = pixelRatio / DEVICE_RATIO;
}

// the grid: the simulation, its derived passes and its volume (made per grid: build)
let sim, derived, vol, scale;
// The material views' march in world cells, on every map (gfx/worldView.js, docs/seamless-world.md)
let worldView = null;
let cutaway = newCutaway(), sliceRevision = 0;
const localCutaway = () => cutawayParams(cutaway, sim.origin.toArray());
const checkpoint = createCheckpoint({
  capture: () => wire('saves').captureCheckpoint(ctx),
  restore: (state, valid) => wire('saves').restoreCheckpoint(ctx, state, valid),
  onChange: state => { toolbar.setCheckpoint(state); pacer.wake(); },
});
const checkpointRestoring = () => checkpoint.state.busy === 'restoring';
// The blocks renderer (gfx/blocks.js) draws the Plain view (src/views.js):
// the world as its cells' visible faces, Minecraft's way, and nothing that
// only feeds the volume's march runs (the derived passes, GI, the volume's
// shadow map). Every other view is the volume's.
const plainView = (id = settings.view) => viewKeyOf(id) === 'plain';
let blocksOn = plainView();
let blocks = null;   // the grid's (made by build() while blocksOn, or by setBlocks)
// world mode (a WORLDS size): the world, the window over it (src/wire/world.js)
let worldMode = null, win = null;
// what differs on this map, small or big (mapKind.js): set by build() with worldMode
let mapKind = kindOf(false);
let wired = false;   // the wires have booted (their invalidate hooks can run)

let graphicsFailure = null;
// A map load that stalls or errors is flagged: on the loading screen while it's up, else a
// toast; and kept in this browser for the bug report (loadWatch.js). A cancelled start is
// not a stall. build: this bundle's hashed name, which names the deploy.
const loadBuild = import.meta.url.split('/').pop();   // this bundle's hashed name: the deploy, in records
const loadWatch = createLoadWatch({ build: loadBuild, alive: () => !graphicsFailure && !launch.startupError,
  report: (record, text) => { if (!launch.flagLoad?.(text)) hud.toast(text, { kind: 'error' }); } });
// What the page was doing when its GPU work stopped (gfx/gpuLoss.js), kept for the bug report.
const gpuLoss = createGpuLossTracker(gpu);
// Graphics stop once, for good (docs/webgpu.md B9): device loss, an uncaptured
// error (ours or three's) or a pipeline that didn't build. After it gpu.frame
// throws the same GraphicsFailure, so every entry point that would record GPU
// work (a step, a stroke, a load, a map) throws it, and the frame loop stops.
// There is no restore: the state lived on the GPU.
// kind: the report's, when the failure isn't the GPU's own (failureKind reads those from the message).
function stopGraphics(error, { kind = failureKind(error.message) } = {}) {
  if (!graphicsFailure) {
    loadWatch.error(error);   // a load under way failing is flagged and recorded (loadWatch.js)
    loadWatch.stop();
    graphicsFailure = error;
    gpuLoss.record({ kind, message: error.message.slice(0, 2000), stack: String(error.stack ?? '').slice(0, 1500), ...gpuLoss.snapshot() });
    invalidateGpuWork();
    const el = document.getElementById('error');
    el.style.display = 'flex';
    const lost = failureKind(error.message) === 'deviceLost' ? `\n${lossDetails(gpuLoss.snapshot())}` : '';
    el.textContent = `${error.message}${lost}\n\nRendering and simulation stopped. Reload to restart.\nUnsaved simulation changes may be lost.`;
    console.error('Graphics stopped:', error);
    launch.failed?.(error);
  }
  return graphicsFailure;
}
gpu.onFailure((error) => stopGraphics(error));
// A gamemode's presentation effect (gfx/presentation.js; maps.js GAMEMODES.effect:
// Animal Crossing's rolling log): the displayed world bends, physics stays flat.
// Selecting one drops TAA's history, ends a stroke and wakes the view.
const presentation = createPresentation(() => {
  post.reset(); pacer.wake();
  hover.valid = false; painting = false;
});
// HDR post: TAA, bloom, AgX tone mapping, the canvas (src/gfx/post.js); made
// after three's renderer, so its scene target is three's (docs/webgpu.md F3).
// A change to its settings wakes the frame loop, as the app's do. Its TAA
// reprojects through the presentation's bend.
const post = createPost(gpu, { presenter, pixScale: gfxUniforms.uPixScale, presentation });
post.settings = new Proxy(post.settings, {
  set(t, k, v) {
    const changed = t[k] !== v;
    t[k] = v;
    if (changed) wakeLoop();
    return true;
  },
});
post.settings.present = pixelRatio / DEVICE_RATIO;   // (applyOutputRatio keeps it)

// the floor grid and the box's edges, and the brush cursor: pipelines of ours in the scene pass (F1)
const overlays = createOverlays(gpu);
const brush = createBrushCursor(gpu);
// the volume's march stops at the opaque meshes in it (gfx/meshCut.js; Sync log S1)
const cut = createMeshCut(gpu);
// the scene kept while only three's meshes move (gfx/meshFrames.js; docs/webgpu.md K3):
// its pipelines build on first use, and the frame after draws with them
const meshFrames = createMeshFrames(gpu, { onReady: () => pacer.wakeMeshes() });

// three.js's scene: the meshes (src/wire's), and two transforms of ours whose
// changes the view key sees (gfx/pacing.js createViewKey): the grid's box
// (`volume`: grid cells → scene; the raymarch draws it) and the floor grid's.
const scene = new THREE.Scene();
const camera = useWebGPUCamera(new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.05, 200));
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
// the left button paints; the right one looks around and Alt + left orbits (camera.js bindCameraMouse);
// Shift + right pans (bindCameraMouse sets RIGHT per press: OrbitControls turns Shift + rotate into a pan)
controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: null };
controls.zoomToCursor = true;
controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_ROTATE };   // one finger paints (touchDown)
// What gpu.three.prepare(object) compiles a new kind of mesh for (B5, F8):
// this camera and scene, and the formats of the scene target three renders
// the meshes into (post's; sized here if no frame has sized it yet). The
// target is the same RenderTarget across resizes (post resizes it in place).
gpu.three.defaults = {
  camera, scene,
  get target() {
    if (!post.sceneTarget.rt) post.setSize(undefined, undefined, post.renderScale);
    return post.sceneTarget.rt;
  },
};

// three's GridHelper(FLOOR_SPAN, FLOOR_SPAN) as it was, now drawn by
// gfx/overlays.js: its transform here (a world's is stretched over it)
const floorGrid = Object.assign(new THREE.Object3D(), { name: 'floorGrid' });
floorGrid.position.y = FLOOR_Y;
scene.add(floorGrid);
const volume = Object.assign(new THREE.Object3D(), { name: 'volume' });
scene.add(volume);

// The key light (gfx/daylight.js): its direction and colour scale follow the
// day clock, in simulation steps. Tools pin it with __app.day.fixed = { az, el }.
const SUN = new THREE.Vector3();
const KEY_LIGHT = [1, 1, 1];
// settings.time (hours) mirrors the clock for the drawer's slider; it isn't saved.
const HOURS = 24;
const TIME_STEP = 0.25;   // h: the slider's resolution, and how far the clock runs before the open drawer redraws it
const day = { clock: 0, fixed: null };
function updateSun() {
  const phase = dayPhase(day.clock);
  keyLight(phase, SUN, KEY_LIGHT, day.fixed);
  settings.time = Math.round(phase * HOURS / TIME_STEP) * TIME_STEP % HOURS;
}
updateSun();

const isTyping = () => {
  const a = document.activeElement;
  return !!(signs?.editing || (a && (a.tagName === 'TEXTAREA' || a.isContentEditable ||
    (a.tagName === 'INPUT' && !['range', 'checkbox', 'button'].includes(a.type)))));
};
const rig = createCameraRig(camera, controls, isTyping, { sensitivity: () => settings.sensitivity, povFov: () => settings.povFov });
// The god view's fly speed, settings.camSpeed (Settings → Camera → Move speed)
const CAM_SPEED_MIN = 0.25, CAM_SPEED_MAX = 3;   // × the distance-scaled speed (camera.js)
const CAM_SPEED_NOTCH = 1.25;                    // × per wheel notch
const CAM_SPEED_STEP = 0.05;                     // the slider's step: a notch lands on one

// the subsystems the wires fill in (src/wire), null while theirs isn't ready
let pov = null, mp = OFFLINE, signs = null, builds = null, spawners = null, perkOrbs = null, arenaMarkers = null;
let lightning = null, scripts = null, descent = null;
let lastShrine = 0;    // the shrine id the last placement's orbs got (0: it set none)
// Stop work that would read back a world the GPU no longer has.
function invalidateGpuWork() {
  sim?.wake(); // reject an outstanding idle certification
  if (wired) for (const w of live) w.invalidate?.(ctx);
}
const anchor = new THREE.Vector2();
let pickPending = false;
// The presentation's frame: scene units → world cells (the grid's box sits at its world
// origin less the anchor, × scale), and the camera that anchors the bend (beneath the eye)
const presentationTransform = new THREE.Matrix4();
function updatePresentation() {
  presentationTransform.makeScale(1 / scale, 1 / scale, 1 / scale).setPosition(anchor.x, 0, anchor.y);
  presentation.update(camera, presentationTransform);
}
// A team match takes over the gamemode (its own effect: none); one that ends gives the map back to Sandbox
povEvents.on('game:start', ({ mode }) => { selectedMode = mode; presentation.select(null); pacer.wake(); });
povEvents.on('game:end', () => {
  if (modeByKey(selectedMode)?.team) { selectedMode = 'sandbox'; presentation.select(null); pacer.wake(); }
});
// the grid's pipelines (B5): coreReady once the ones a frame draws with are built
let coreReady = false, coreWait = Promise.resolve();
// a big map's: what its frame draws with is built, the simulation's step kernels maybe not yet (build)
let worldDrawReady = false, worldDrawWait = Promise.resolve();
const readySims = new WeakSet();   // simulations whose own pipelines are ready (a load can be recorded)
let viewTime = 0;   // s the scene's animations have run (FrameUniforms.time: it runs with the simulation)

let replicaMap = null;
// The sea past a small map's walls where its water reaches them (gfx/edgeSea.js
// boxEdgeSea): { words, count, sea } or null. It is found from the cells each
// whole-grid load brings (build: a map's scene, a save, the Clear; the Islet's
// from its scene's twin, loadPreset; a box host's frames on a guest, boxSeaFrom).
// Every undo snapshot keeps the one it was taken under, so undoing a load
// takes its sea back too (undo). What the water does after the load leaves it
// as it was, as a big map's (worldSea) is its scene's.
let boxSea = null;
const STATE_RGBA = 4;   // floats a texel of a CPU-built state: id, °C, life, ctype (sim.js load)
function build(savedWorldSize = null) {
  clearCheckpoint();
  cutaway = newCutaway(); sliceRevision++;
  toolbar.setSlice(cutaway);
  if (!mp.replica) { replicaMap = null; mp.resumeSolo?.(); }
  if (graphicsFailure) throw graphicsFailure;
  pov?.exit(true);   // the body lives in the old grid
  pov?.worldReplaced();
  if (sim) {
    for (const w of live) w.detach?.(ctx);
    // (what is recorded on the old grid goes out first: each dispose flushes)
    worldView?.dispose();
    worldView = null;
    vol.dispose();
    blocks?.dispose();
    blocks = null;
    derived?.dispose();
    physicsV2?.dispose();
    physicsV2 = null;
    v2Running = false;
    sim.dispose();
  }
  worldMode = replicaMap?.mode === 'world' ? { win: replicaMap.dims, size: replicaMap.size } : settings.size in WORLDS ? worldModeOf(settings.size, settings.scene) : null;
  if (worldMode && savedWorldSize) worldMode = { ...worldMode, size: savedWorldSize };
  if (worldMode && !wire('world')) {
    // (until the world's port lands: the box, and why)
    worldMode = null;
    settings.size = boxSize;
    hud.toast(`${notYet('World maps')}. Here is a box instead`, { kind: 'error' });
  }
  // a grid the device can't hold (B2; from a link or the menu's first Start): the default box, and why
  const refused = gridRefusal(worldMode?.win ?? SIZES[settings.size]);
  if (refused) {
    hud.toast(`${dimsName(worldMode?.win ?? SIZES[settings.size])} ${refused}. Here is a ${dimsName(SIZES[BOX_DEFAULT])} box instead`, { kind: 'error' });
    worldMode = null;
    settings.size = boxSize = BOX_DEFAULT;
  }
  const [nx, ny, nz] = worldMode?.win ?? SIZES[settings.size];
  mapKind = kindOf(!!worldMode);
  win = null;
  workFocus = workEye = parked = heldCenter = null;
  nativeRayStroke = null;
  // A guest's grid gets its native owner too: it holds the host's frames as native cells (net/codec.js
  // unpack) without ticking, and runs them once the session ends (a box guest plays on alone). Without
  // one, a box built while guesting never stepped again under V2 (v2Active needs an owner).
  sim = new Simulation(gpu, nx, ny, nz, { windowed: mapKind.streamed, world: worldMode?.size });
  physicsV2 = new V2mod.PhysicsV2(sim, V2mod.options);
  const owner = physicsV2;
  owner.integrationReady = sim.prepareNative(owner);
  owner.integrationReady.then(() => wakeLoop(), () => {});
  derived = new Derived(sim);
  blocksOn = plainView();
  const bootView = viewKeyOf(settings.view);
  vol = createVolume(gpu, sim, { shadows: !blocksOn && viewShadows(bootView) && (!isMaterialView(bootView) || !!warpNow()?.k), sourceAppearance: !mapKind.presets && !!sceneByKey(settings.scene).importManifest?.appearance,
    onVariant: () => pacer.wake() });   // (the rich optics' variant: gfx/opticsScan.js)
  worldView = createWorldView(gpu, sim, { volume: vol, renderer: params.get('renderer'), onVariant: () => pacer.wake() });
  if (blocksOn) blocks = createBlocks(gpu, sim, { world: mapKind.streamed });
  // a write from anywhere (a tool's stroke, a load) wakes the frame loop (F7)
  const s = sim, simWake = s.wake.bind(s);
  s.wake = () => { simWake(); wakeLoop(); };
  // a box's sea past its walls (boxSea) comes with each CPU-built load (state A's
  // ids, cellTexel order: sim.load) and goes with each undo snapshot
  boxSea = null;
  if (mapKind.edgeSeaFromCells) {
    const simLoad = s.load.bind(s), simSnapshot = s.snapshot.bind(s);
    s.load = (A, B) => { simLoad(A, B); boxSea = boxEdgeSea((x, y, z) => A[s.cellTexel(x, y, z) * STATE_RGBA], [nx, ny, nz]); };
    s.snapshot = (...args) => { simSnapshot(...args); s.history.at(-1).edgeSea = boxSea; };
  }
  applyGravity();
  sim.airT = mapKind.sceneAir ? sceneByKey(settings.scene).airT ?? PHYS.AMBIENT : PHYS.AMBIENT;   // (a box: room temperature)
  applySimModes(sim, settings);
  scale = 10 / Math.max(nx, nz);
  volume.scale.setScalar(scale);
  // the pipelines a frame needs (warm from the start menu, or building now)
  coreReady = false;
  worldDrawReady = false;
  s.ready.then(() => readySims.add(s), () => {});
  const nativeOwner = physicsV2;
  // What a frame draws with. V2's native owner holds the cells a big map's renderer reads, so it is
  // one of them; V1's step kernels (s.ready: move, react) are not, only stepping is (worldDrawReady).
  const draw = [...(nativeOwner ? [nativeOwner.ready, nativeOwner.integrationReady] : []), derived?.ready, vol.ready, vol.noiseReady, post.ready, overlays.ready, brush.ready,
    blocks ? blocks.ready : viewReadyOf(viewKeyOf(settings.view), baseDetail(), !!warpNow()), ...(worldView ? [worldView.ready] : [])];
  const core = coreWait = Promise.all([s.ready, ...draw]).then(() => {
    if (coreWait === core) { coreReady = true; wakeLoop(); }
  });
  core.catch(() => {});   // (a pipeline that fails stops graphics: stopGraphics says why)
  // A big map's World load and first frame go on while the simulation's step kernels build
  // (cold, move alone took 5.4 s in Chrome and the World load waited for it: 2026-10-22, Island):
  // the loop ticks render-only till coreReady (tick), as during a Descent terrain handoff.
  worldDrawWait = mapKind.stepKernelsLater ? Promise.all(draw) : core;
  if (mapKind.stepKernelsLater) worldDrawWait.then(() => { if (coreWait === core && !coreReady) { worldDrawReady = true; wakeLoop(); } }, () => {});
  prepareGI();
  for (const w of live) w.attach?.(ctx);   // (a world's window sets sim.origin)
  // the grid starts centred on the scene's origin
  anchor.set(sim.origin.x + nx / 2, sim.origin.z + nz / 2);
  // the floor grid: under a box, or across a world's whole footprint
  const span = mapKind.streamed ? [win.size[0] * scale, win.size[2] * scale] : [FLOOR_SPAN, FLOOR_SPAN];
  floorGrid.scale.set(span[0] / FLOOR_SPAN, 1, span[1] / FLOOR_SPAN);
  floorGrid.position.x = mapKind.streamed ? (win.size[0] / 2 - anchor.x) * scale : 0;
  floorGrid.position.z = mapKind.streamed ? (win.size[2] / 2 - anchor.y) * scale : 0;
  floorGrid.updateMatrixWorld();
  placeVolume();
  // The cumulus deck over every map, small and big: the sky pass draws it
  // (gfx/overlays.js), and its shadows fall in every sun lookup. Its height
  // counts from a world's sea (wire/world.js attach, above) or a box's floor.
  gfxUniforms.uClouds.value = true;
  if (mapKind.seaLevel !== null) gfxUniforms.uCloudSea.value = mapKind.seaLevel;
  applyDetail();

  const h = ny * scale;
  if (mapKind.streamed) homeOver(anchor.x, anchor.y);
  else rig.setHome(new THREE.Vector3(11, h * 0.9 + 3, 13), new THREE.Vector3(0, h * 0.25, 0));
  rig.setMaxSpeed(mapKind.camSpeedMax);
  rig.reset(true);
  // an arena only fits its own grid: in another, the lab
  if (mapKind.presets && settings.preset in FIXED_PRESET_GRID && FIXED_PRESET_GRID[settings.preset] !== settings.size) settings.preset = 'lab';
  loadPreset(settings.preset, false);   // (once the simulation's pipelines are ready: whenSimReady)
}

// Runs fn now if the simulation's own pipelines are built (a load or a stroke
// can be recorded), else once they are, unless the grid was rebuilt meanwhile.
function whenSimReady(fn) {
  if (readySims.has(sim)) { fn(); return; }
  const s = sim;
  s.ready.then(() => { if (s === sim && !graphicsFailure) fn(); }, () => {});
}

// Lit material views draw every switched-on close-up feature (gfx/detail.js), on every map.
const baseDetail = () => (isMaterialView(settings.view) ? detailDefines(settings) : {});

// The GI's kernels (derived.prepareGI, U9) build with lit material views
// (B5: at boot in one, or on switching to it). Until they
// are built updateGI records nothing and the probes stay dark; their ready
// re-keys the derived passes (giBuilt), so the next frame traces them, and
// test.ready() waits for them (giWait).
let giWait = Promise.resolve(), giBuilt = 0;
function prepareGI() {
  const d = derived;
  if (!d || blocksOn || !isMaterialView(settings.view) || worldView?.draws(viewKeyOf(settings.view), !!warpNow()?.k)) return;
  const p = giWait = Promise.resolve(d.prepareGI()).then(() => { if (d === derived) { giBuilt++; wakeLoop(); } });
  p.catch(() => {});   // (a kernel that fails stops graphics: stopGraphics says why)
}

// World: the god view's home over world column (x, z) (src/wire/world.js)
function homeOver(x, z) { wire('world')?.homeOver(ctx, x, z); }

// The grid's box in the scene: at its world origin, so a window moving over
// the world leaves the camera and everything already drawn where they are.
function placeVolume() {
  volume.position.set((sim.origin.x - anchor.x) * scale, 0, (sim.origin.z - anchor.y) * scale);
  volume.updateMatrixWorld();
}
let worldFocus = null, villageFocus = null;

// Is grid point p inside the window's columns (x and z)? Painting and tools
// act only there: beyond it, in a world, is ground the window doesn't hold.
const inWindow = (p) => p.x >= 0 && p.x < sim.g.nx && p.z >= 0 && p.z < sim.g.nz;
// Whether the god view aims at the whole map (gfx/worldView.js pick, over the world copy the far view draws
// too) rather than physics' window: a big map's host or solo god view, the view flat (a bent one, the rolling
// log, keeps the window's pick, which walks its parabola). Then a press past the window brings it there.
const worldAim = () => mapKind.streamed && !pov?.active && !mp.replica && !warpNow() && !!worldView?.picks;
// The god view's eye, world cells [x, z].
const eyeColumn = () => [camera.position.x / scale + anchor.x, camera.position.z / scale + anchor.y];
// Work at world column (x, z): physics' window comes to it (godFocus) and stays while the eye stays near.
function workAt(x, z) {
  if (!worldAim()) return;
  workFocus = [x, z];
  workEye = eyeColumn();
  pacer.wake();
}
// Whether the window has come to rest where its focus asks (wire/world.js: it walks WIN_STEP cells a frame).
const windowAtRest = () => !win?.goal || (win.goal[0] === sim.origin.x && win.goal[2] === sim.origin.z);

// A grid cell found by a pick asked for with the window at origin o: where
// it is in the window now (it may have moved since), in place.
function pickedNow(cell, o) {
  cell.x += o.x - sim.origin.x;
  cell.z += o.z - sim.origin.z;
  return cell;
}

// Multiplayer guests follow the host's grid size (a box: never World).
function setGrid(dims, meta = null) {
  if (checkpointRestoring()) return false;
  // Replica terrain is not proof of this client's authored map identity.
  // Keep its local manifest disabled even if the guest later plays on solo.
  if (mp.replica) savedScenePlaques = [];
  if (replicaMap?.id === meta?.id && mapKind.streamed === (meta?.mode === 'world') && [sim.g.nx, sim.g.ny, sim.g.nz].every((n, i) => n === dims[i])) return true;
  const size = Object.keys(SIZES).find((k) => SIZES[k].every((n, i) => n === dims[i]));
  if (meta?.mode === 'world') {
    const s = sceneByKey(meta.scene), expected = s && worldOf(WORLDS.world, s);
    const supported = expected && [expected.size, s.legacySize].some(d => d?.every((n, i) => n === meta.size[i]));
    if (!s || s.key !== meta.scene || !supported || dims[1] !== meta.size[1] || dims.some((n, i) => n > meta.size[i]) || !gridFits(dims)) return false;
    settings.size = 'world'; settings.scene = meta.scene; worldSeed = meta.seed;
    selectedMode = 'sandbox'; presentation.select(null);
  } else {
    if (!size || !gridFits(SIZES[size])) return false;
    settings.size = boxSize = size;
  }
  replicaMap = meta ? { ...meta, dims } : null;
  // a host on a scene's older saved world size (legacySize): the guest's world is built at that size too
  const legacy = meta?.mode === 'world' ? sceneByKey(meta.scene)?.legacySize : null;
  build(legacy?.every((n, i) => n === meta.size[i]) ? legacy : null);
  return true;
}

// The cells of size `size`'s grid (SIZES, or a WORLDS window with scene `scene`).
const dimsOf = (size, scene = settings.scene) => (size in WORLDS ? worldModeOf(size, scene).win : SIZES[size]);
// A grid the device can't hold is refused, with the reason (B2). True if it can.
function gridFits(dims) {
  const why = gridRefusal(dims);
  if (why) hud.toast(`${dimsName(dims)} ${why}`, { kind: 'error' });
  return !why;
}

// Switch the grid to `size` (SIZES or WORLDS) and rebuild. False if the device can't hold it.
function setSize(size, savedWorldSize = null) {
  if (checkpointRestoring()) return false;
  // Only an explicitly supported historical size can override a map's current size.
  if (savedWorldSize && (!(size in WORLDS) || !sceneByKey(settings.scene).legacySize?.every((n, i) => n === savedWorldSize[i]))) return false;
  if (mp.frozen) { mp.resumeSolo(); replicaMap = null; }
  if (graphicsFailure) throw graphicsFailure;
  if (!gridFits(dimsOf(size))) return false;
  settings.size = size;
  // a grid that is no longer the gamemode's map (or a mode the map doesn't have): Sandbox
  const resolved = resolveMode(mapOf(settings), selectedMode);
  if (resolved.key !== selectedMode || mapOf(settings)?.size !== size) startMode('sandbox');
  if (size in SIZES && !FIXED_PRESET_GRIDS.has(size)) boxSize = size;
  build(savedWorldSize);
  save();
  return true;
}

// A map (maps.js) is a scene at its own grid size: the settings that load it.
function useMap(m) {
  settings.size = m.size;
  if (kindOfMap(m).presets) { settings.preset = m.preset; boxSize = m.size; }
  else settings.scene = m.scene;
}
// The start menu's Start over a running game (src/main.js): the map, loaded
// fresh (the current one starts over), then its gamemode.
function openMap(key, mode = 'sandbox') {
  if (checkpointRestoring()) return false;
  if (mp.frozen) { mp.resumeSolo(); replicaMap = null; }
  if (graphicsFailure) throw graphicsFailure;
  const m = mapByKey(key), kind = m && kindOfMap(m);
  if (!m || mp.guard() || (kind.streamed && mp.guardWorld())) return false;
  // Halo, Big Team Battle and the other team modes stay on their own maps (mapKind.js coopSandboxOnly)
  if (kind.coopSandboxOnly && mp.role === 'host' && mode !== 'sandbox') { hud.toast('World co-op supports Sandbox exploration only.'); return false; }
  if (kind.streamed && !wire('world')) { hud.toast(notYet(`${m.name} (World maps)`), { kind: 'error' }); return false; }
  if (!gridFits(dimsOf(m.size, m.scene))) return false;
  loadWatch.start(m.key, { step: 'drawing the new map', onScreen: true });
  modeEpoch++;
  pov?.game?.end();   // cancel pending team loads before replacing their world
  pov?.mission?.end();
  // the gamemode, and its presentation effect, before the grid: the build then
  // waits on the view's pipelines as they will draw (B5: the rolling log's
  // curved variants, behind the loading screen); startMode below finds them chosen
  const chosen = resolveMode(m, mode);
  const modeView = viewForMode(chosen, settings.view, m);
  if (modeView !== settings.view) setView(modeView);
  selectedMode = chosen.key;
  presentation.select(chosen.effect ?? null);
  if (kind.presets && settings.size === m.size) loadPreset(m.preset);   // (undoable, as any box scene)
  else { useMap(m); setSize(m.size); }
  hud.toast(`Loaded ${m.name}`);
  scoreboard.reset();   // a new map: the sandbox's kills and deaths start over, as a GMod server's frags do
  startMode(mode, { fresh: true }).catch((err) => console.error('The match failed to start', err));
  return true;
}
// Animal Crossing on Tinker Creek: the drop point in front of your cottage (grid cells), else null
function villageSpawn() {
  if (selectedMode !== 'animalCrossing' || win?.scene.key !== 'willowCove') return null;
  return new THREE.Vector3(win.P.size[0] / 2 + VILLAGE_HOMES[0] + HOME_ENTRY.x, VILLAGE_FLOOR, win.P.size[2] / 2 + VILLAGE_Z + HOME_ENTRY.z).sub(sim.origin);
}
// Keep the user's setting intact when entering/leaving a low-gravity gamemode.
function applyGravity() {
  if (sim) sim.gravity = settings.gravity * (modeByKey(selectedMode)?.gravityScale ?? 1);
}
// the map and gamemode playing now, for the menu to open on
function currentMap() {
  return { map: mapOf(settings)?.key ?? null, mode: pov?.game?.running ? pov.game.mode : selectedMode };
}
// The gamemode (maps.js GAMEMODES) on the map just loaded: its presentation effect (Animal Crossing's
// rolling log), and a team gamemode's match (src/game, where the build has it) in the body. Sandbox
// ends any match running. The match waits for the body to drop in (game.start needs the player: the
// first drop-in builds it), while the bots' module loads beside it; a map loaded just now (fresh)
// isn't loaded again for the match. Resolves true once it runs.
async function startMode(mode, { fresh = false } = {}) {
  if (checkpointRestoring()) return false;
  // (mapKind.js coopSandboxOnly)
  if (mode !== 'sandbox' && mapKind.coopSandboxOnly && mp.role && mp.role !== 'solo') { hud.toast('World co-op supports Sandbox exploration, not matches or progression.'); return; }
  const epoch = ++modeEpoch;
  villageFocus = null;
  const chosen = resolveMode(mapOf(settings), mode);
  const game = pov?.game;
  pov?.mission?.end();
  if (chosen.key !== selectedMode) {
    const modeView = viewForMode(chosen, settings.view, mapOf(settings));
    if (modeView !== settings.view) setView(modeView);
  }
  selectedMode = chosen.key;
  applyGravity();
  ctx.industry?.modeChanged();
  presentation.select(chosen.effect ?? null);
  pacer.wake();
  if (chosen.key !== 'animalCrossing') pov?.village.setEnabled(false);
  if (chosen.key === 'animalCrossing' && pov && win?.scene.key === 'willowCove') {
    game?.end();
    const world = win;
    pov.exit(true);
    try {
      await world.whenReady();
      if (epoch !== modeEpoch || win !== world) return false;
      // Stream toward the cottage rather than reloading the world: existing voxel edits survive.
      // A cancelled entry cannot restore another entry's temporary focus; a tool's worldFocus stays its own.
      const homeFocus = [world.P.size[0] / 2 + VILLAGE_HOMES[0], world.P.size[2] / 2 + VILLAGE_Z];
      villageFocus = homeFocus;
      try {
        await wire('world')?.streamToFocus(ctx, () => epoch === modeEpoch && win === world);
        if (epoch !== modeEpoch || win !== world) return false;
        pov.village.setEnabled(true, world.P);
        if (!pov.active) await pov.enter({ valid: () => epoch === modeEpoch });
      } finally { if (villageFocus === homeFocus) villageFocus = null; }
    } catch (error) {
      if (epoch === modeEpoch) { pov.village.setEnabled(false); hud.toast('Could not enter your home. Try starting Animal Crossing again.', { kind: 'error' }); }
      console.error('Village failed to start', error);
    }
    return false;
  }
  if (chosen.key === 'crueltySquad' && pov) {
    game?.end();
    const map = mapOf(settings);
    pov.exit(true);
    if (mapKind.streamed) {
      const world = win, focus = [map.mission.spawn[0], map.mission.spawn[2]];
      // Reuse the authored-mode focus seam: switching from far-away Sandbox
      // must load the source spawn, not teleport into nonresident voxel cells.
      villageFocus = focus;
      try {
        await world.whenReady();
        await wire('world')?.streamToFocus(ctx, () => epoch === modeEpoch && win === world);
        if (epoch !== modeEpoch || win !== world) return false;
      } finally { if (villageFocus === focus) villageFocus = null; }
    }
    if (epoch !== modeEpoch) return false;
    const at = new THREE.Vector3(...map.mission.spawn).sub(sim.origin);
    await pov.enter({ at, swoop: 0, valid: () => epoch === modeEpoch });
    if (epoch !== modeEpoch || !pov.player) return false;
    pov.setLook(map.mission.spawnYaw ?? 0, 0);
    return pov.mission.start(map);
  }
  if (!chosen.team || !game) {
    game?.end();   // (end() also cancels a match still starting)
    const map = mapOf(settings);
    // Intentional (user request, 2026-10-25): authored exploration begins at
    // its entrance, not above an opaque roof. Other Sandbox maps keep god view.
    if (map?.startInPov && pov) {
      if (fresh) pov.exit(true);
      await enterAuthoredMap(pov, () => epoch === modeEpoch, map.spawnYaw ?? 0);
    }
    if (chosen.key === 'noita' && pov && !pov.active) pov.enter();   // its rules are the map's (Descent)
    return false;
  }
  game.prepare();
  // the start menu's Play over a game is a click: the mouse is taken now, while it counts as a
  // gesture (a drop-in from the god view asks for it itself)
  if (pov.active && !pov.locked) try { canvas.requestPointerLock?.()?.catch?.(() => {}); } catch { /* not allowed here */ }
  // Halo puts you in your eyes at a spawn: no swoop down from the god view, no sandbox key hint
  await pov.enter({ swoop: 0 });
  mark('entered');
  if (epoch !== modeEpoch || !pov.player) return false;   // (a later map/mode took over, or it couldn't drop in: pov.enter said why)
  return game.start(chosen.key, { fresh });
}
// maps.js is plain data the menu loads on its own: it must agree with the tables here
for (const m of MAPS) {
  const dims = m.size in WORLDS ? worldOf(WORLDS[m.size], sceneByKey(m.scene)).size : SIZES[m.size];
  const ok = dims && dims.every((n, i) => n === m.dims[i]) && (kindOfMap(m).presets ? m.size in SIZES : m.size in WORLDS && sceneByKey(m.scene).key === m.scene);
  if (!ok) console.error(`maps.js: map '${m.key}' doesn't match app.js (size '${m.size}', ${m.dims.join('×')})`);
}
if (WORLD_DIMS.some((n, i) => n !== WORLD_SIZE[i])) console.error('maps.js: WORLD_DIMS is not shaders/farShared.js WORLD_SIZE');
// cells [nx, ny, nz] for a toast: '128^3' (as maps.js sizeTag), '160 × 96 × 160'
const dimsName = (d) => (d.every((n) => n === d[0]) ? `${d[0]}^3` : d.join(' × '));

// what undoing a scene load names: its map ('Undone Lab'), and the Empty map, TPT's Clear
function sceneLabel(preset) { return preset === 'empty' ? 'Clear' : MAPS.find((m) => m.preset === preset)?.name ?? preset; }
// Box scenes another unit's port builds: the Islet is the world's generator on a box (src/wire/world.js).
const presetWire = (name) => (name === 'island' ? 'world' : null);
function loadPreset(name, undoable = true) {
  if (checkpointRestoring()) return false;
  name = freshPresetKey(name);
  if (mp.frozen && undoable) { mp.resumeSolo(); replicaMap = null; }
  if (mp.replica) return false;
  ctx.resetWeather?.();
  if (graphicsFailure) throw graphicsFailure;
  if (undoable && mp.guard()) return false;
  if (undoable && ctx.industry?.pending) { hud.toast('Wait for the machine transfer before changing the scene.'); return false; }
  ctx.electronics?.reset();
  if (mapKind.presets && presetWire(name) && !wire(presetWire(name))) {
    hud.toast(`${notYet(sceneLabel(name))}. Here is the Lab instead`, { kind: 'error' });
    name = 'lab';
  }
  let sceneEntry;
  if (undoable && mapKind.sceneUndo) {
    // Scene undo must restore shrine offers, registered machines and conserved
    // pump cargo, not just their cells. Brush snapshots stay terrain-only.
    let industry;
    try { if (ctx.industry) industry = ctx.industry.toJSON(); }
    catch (error) { hud.toast(error.message); return false; }
    sim.snapshot(sceneLabel(name));
    sceneEntry = sim.history.at(-1);
    const scenePlaques = ctx.getScenePlaques();
    sceneEntry.note = {
      preset: settings.preset,
      perkOrbs: perkOrbs?.toJSON() ?? [],
      scenePlaques: scenePlaques ? decodeScenePlaques(scenePlaques) : null,
      industry,
    };
  }
  shapeDrag = pendingShape = null;
  clearCheckpoint();
  wire('world')?.cancelIsland();
  settings.preset = name;
  savedScenePlaques = null;
  if (resolveMode(mapOf(settings), selectedMode).key !== selectedMode) startMode('sandbox');   // (not the gamemode's map now)
  // A big map's world goes in once the passes it is written with are built (wire/world.js
  // loadScene), not behind the simulation's step kernels: its World load starts from it.
  if (!mapKind.presets && !mp.replica) wire('world').loadScene(ctx);
  // (the cells go in once the simulation's pipelines are built: at boot, behind the loading screen)
  whenSimReady(() => {
    if (mp.replica || settings.preset !== name) return;
    let sceneBuild = null;
    if (!mapKind.presets) { /* loaded above */ }
    else if (name === 'empty') sim.clear();
    // (the Islet fills on the GPU, from the island scene: world/gpu.js loadIsland's world P. Its sea past
    // the walls comes from that scene's CPU twin, as a big map's does, once the cells land)
    else if (name === 'island') wire('world').loadIsland(ctx, sceneEntry, (P) => {
      if (mapKind.edgeSeaFromCells) boxSea = sceneEdgeSea(sceneByKey('island'), P);
    })?.catch(stopGraphics);
    else sceneBuild = buildPreset(name, sim);
    arenaLayout = mapKind.presets && name in ARENA_PRESETS ? sceneBuild : null;
    resetSimModes();
    ctx.industry?.reset(sceneBuild?.devices !== undefined
      ? { devices: sceneBuild.devices }
      : { starters: name === 'quarry' && mapKind.presets });
    post.reset();
    signs?.clear();
    elementInspector.close();
    resetSpawners(name);
    pov?.worldReplaced();
  });
  save();
  return true;
}

// A new scene clears the spawners; the lab comes with an enemy spawner of its
// own. An arena sets its shrines' perk orbs, its team banners, and player
// spawners at red's spawn points (V drops you into the red base).
function resetSpawners(name) {
  perkOrbs?.clear();
  arenaMarkers?.clear();
  pov?.vehicles.spawnLayout(arenaLayout);   // an arena's jeeps and hoverbikes (null clears the last arena's)
  pov?.game.useLayout(arenaLayout);          // its spawns, flags, hills and core for the team games (null: the lab's)
  if (!spawners) return;
  spawners.clear();
  if (name === 'lab' && mapKind.presets) spawners.add(SPAWNER.ENEMY, new THREE.Vector3(Math.round(sim.g.nx * LAB_ENEMY_AT[0]), 0, Math.round(sim.g.nz * LAB_ENEMY_AT[1])));
  const a = arenaLayout;
  if (!a) return;
  for (const p of a.spawns.red) spawners.add(SPAWNER.PLAYER, new THREE.Vector3(p[0] + 0.5, p[1], p[2] + 0.5));
  for (const s of a.shrines) perkOrbs?.shrineAt(shrineAltars(s).map((p) => new THREE.Vector3(...p)));
  arenaMarkers?.set(ARENA_BANNERS[name] ?? []);
}
// the loaded arena's layout (arenas/damValley.js DAM_VALLEY_LAYOUT), else null: __app.arena
let arenaLayout = null;

// ---------------------------------------------------------------- picking & brush
const pointer = new THREE.Vector2();
let pointerInside = false;
let pointerPickDirty = false;   // a new pointer ray needs a pick even if the scene stayed cached
let pointerClient = [0, 0];
const raycaster = new THREE.Raycaster();
const hover = { valid: false, cell: new THREE.Vector3(), face: 0, id: -1, T: 0, P: 0 };
let painting = false;
let strokePainted = false;    // the stroke under way has painted at least once
let releasePending = false;   // its button went up before it had: it stops after its next paint
let strokeTool = E.SAND;   // what the stroke under way paints: the selected tool, or the tool gun's eraser
let strokeDist = 0;        // cells from the eye along the aim that a tool gun stroke of an element pours at
let toolGunOut = false;    // the tool gun is in hand this frame (toolGun.aim)
let toolGunBuilding = false; // its input is live, not behind a menu or unlocked
let dragAxis = 1, dragCoord = 0;  // world cells, even if the window shifts
// A big map's god view works where you aim (Minecraft's simulation distance follows the player; an editor's
// player is its cursor): a press anywhere on the map brings physics' window there (workFocus, world cells
// [x, z], wire/world.js godFocus), and it stays while you work there. It goes back to following the eye once
// the eye has flown WORK_FOCUS_RELEASE windows' widths from where it was set.
const WORK_FOCUS_RELEASE = 0.5;   // × the window's width: eye travel that hands the window back to the view
// A press whose spot the window doesn't hold yet waits for it this long (the window walks WIN_STEP cells a
// frame: across a 1024-cell island in about two seconds), then it's dropped and says so.
const WORK_ARRIVAL_MS = 5000;
let workFocus = null, workEye = null;
let parked = null;        // a one-click or fill press waiting for the window: { e, hover (world cells), at }
let heldCenter = null;    // a click's brush centre (world cells) while its one paint waits for the window
let heldAt = 0;
const brushCenter = new THREE.Vector3();
let brushValid = false;
// The Wind tool blows the way the brush moves (TPT WIND.cpp takes the mouse's
// motion between frames): where the stroke last painted, in world cells, so a
// moving World window (docs/scaling.md D11) doesn't count as a gust.
const windFrom = new THREE.Vector3();
let windFromValid = false;
const invVolume = new THREE.Matrix4();

// The pointer's ray in grid cells (the camera unjittered: casts are made outside post's frame).
function gridRay() {
  raycaster.setFromCamera(pointer, camera);
  return raycaster.ray.clone().applyMatrix4(invVolume.copy(volume.matrixWorld).invert());
}

// In POV the pick follows the crosshair (the screen centre) instead of the pointer.
// The ray is marched by the volume's pick kernel (gfx/volume.js, F5), recorded
// with the next frame (post's compute hook) or on its own, and its result lands
// 1-3 frames later; a pick asked for on an old grid is dropped.
const povRay = new THREE.Ray();
// The bend's parameters while a presentation effect bends the view (the pick
// walks the displayed ray then), else null.
const warpNow = () => (presentation.active ? presentation.parameters : null);
// the crosshair's ray, on screen: in first person from the displayed eye
const aimScreenRay = () => pov?.aimRay(povRay.origin, povRay.direction, presentation.active);
const skipPickLiquids = () => !!pov?.active && !gearByKey(pov.toolbelt?.selectedKey)?.pickLiquids;
// Grid point p where the presentation shows it (out; p itself when flat).
function presentationPoint(p, out = new THREE.Vector3()) {
  return out.fromArray(warp(p.clone().add(sim.origin).toArray(), presentation.parameters)).sub(sim.origin);
}
// A grid ray as the screen shows it: the displayed straight ray's parabola in
// grid cells (presentationMath.js inverseRay), t along the displayed ray.
function screenCurve(ray) {
  const r = inverseRay(ray.origin.clone().add(sim.origin).toArray(), ray.direction.toArray(), presentation.parameters);
  const origin = sim.origin.toArray();
  r.C = r.C.map((v, i) => v - origin[i]);
  return r;
}
function screenAt(ray, t, out) { return out.fromArray(rayPoint(screenCurve(ray), t)); }
// Where the screen's ray meets height `height` (grid cells), or null.
function screenPlane(ray, height, out, axis = 1) {
  if (!presentation.active) {
    const n = plane.normal.set(0, 0, 0).setComponent(axis, 1);
    return ray.intersectPlane(plane.set(n, -height), out);
  }
  const r = screenCurve(ray), t = planeRoots(r, axis, height).find((x) => x >= 0);
  return t == null ? null : out.fromArray(rayPoint(r, t));
}
function requestPick() {
  const fromPov = !!aimScreenRay();
  if (pickPending || (!pointerInside && !fromPov)) return;
  pointerPickDirty = false;
  const ray = fromPov ? povRay : gridRay();
  const skipLiquids = fromPov && skipPickLiquids();
  pickPending = true;
  const from = sim, o = sim.origin.clone(), revision = presentation.revision, slice = sliceRevision;
  const whole = !fromPov && worldAim();   // (the whole map: its cell comes back in world cells)
  (whole ? worldView.pick(ray.origin.clone().add(o), ray.direction, false, cutawayParams(cutaway)) : vol.pick(ray.origin, ray.direction, warpNow(), skipLiquids, localCutaway())).then((hit) => {
    pickPending = false;
    if (from !== sim || revision !== presentation.revision || slice !== sliceRevision || skipLiquids !== skipPickLiquids()) return;   // a new grid/effect/tool since
    hover.valid = hit.valid;
    if (hover.valid && whole) hover.cell.fromArray(hit.cell).sub(sim.origin);   // (window cells now; it may lie past the window)
    else if (hover.valid) {
      pickedNow(hover.cell.fromArray(hit.cell), o);
      hover.valid = inWindow(hover.cell);
    }
    if (hover.valid) {
      hover.face = hit.face;
      hover.id = hit.id;
      hover.T = hit.T;
      hover.P = hit.P;
    }
    wakeLoop();   // (the brush follows the pick)
  }, () => { pickPending = false; });
}

// One-off pick along a grid-space ray (ro, rd), e.g. to find the ground: resolves to
// { valid, cell, face, id, T, P } like `hover`. visible: the ray is one on screen
// (from the eye through a pixel), which a presentation effect bends: it walks the
// displayed ray then. Physics' rays (the ground, the body) keep the flat path.
// whole: on a big map's god view, the whole map (worldAim): its cell may lie past the window.
function pickRay(ro, rd, visible = false, whole = false) {
  const o = sim.origin.clone(), from = sim, revision = presentation.revision, slice = sliceRevision;
  if (visible && whole && worldAim()) {
    return worldView.pick(new THREE.Vector3().copy(ro).add(o), rd, false, cutawayParams(cutaway)).then((hit) => {
      const cell = new THREE.Vector3().fromArray(hit.cell).sub(sim.origin);
      return { valid: from === sim && revision === presentation.revision && slice === sliceRevision && hit.valid, cell, face: hit.face, id: hit.id, T: hit.T, P: hit.P };
    });
  }
  return vol.pick(ro, rd, visible ? warpNow() : null, false, visible ? localCutaway() : undefined).then((hit) => {
    const cell = pickedNow(new THREE.Vector3().fromArray(hit.cell), o);
    return { valid: from === sim && (!visible || (revision === presentation.revision && slice === sliceRevision)) && hit.valid && inWindow(cell), cell, face: hit.face, id: hit.id, T: hit.T, P: hit.P };
  });
}


const isTool = () => settings.tool < 0;

// an element's brush sits on the hovered face; a brush tool's (erase, heat) is centred in the hovered cell
function hoverOnSlice() {
  if (!cutaway.enabled || !hover.valid || hover.id < 0) return false;
  const { axis, sign, coord } = cutaway;
  return hover.face === axis * 2 + (sign < 0 ? 1 : 0)
    && hover.cell.getComponent(axis) + sim.origin.getComponent(axis) + (sign > 0 ? 1 : 0) === coord;
}
function hoverBrushCenter(out, tool = settings.tool) {
  const axis = Math.floor(hover.face / 2);
  const sign = hover.face % 2 === 0 ? 1 : -1;
  out.copy(hover.cell).addScalar(0.5);
  // On a cut the adjacent cell in the normal direction is hidden. Centre
  // the brush on the retained face instead, like heat and erase already do.
  if (!hoverOnSlice() && (tool >= 0 || hover.id < 0)) out.setComponent(axis, out.getComponent(axis) + sign * (settings.radius + 0.5));
  return out;
}

const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const tmpV = new THREE.Vector3();
function updateBrush() {
  brushValid = false;
  if (ctx.industry?.building || selectedMode === 'factory') {
    brush.set({ visible: false });
    builds?.update({ hover, active: false });
    return;
  }
  if (shapeDrag && (shapeDrag.sim !== sim || shapeDrag.pov !== !!pov?.active)) shapeDrag = null;
  if (pov?.active) { updateGunBrush(); return; }
  if (shapeDrag) {
    updateShapeDrag();
    showShapeDrag();
    return;
  }
  if (isBrush(settings.tool)) {
    if (painting && releasePending && heldCenter) {
      brushCenter.copy(heldCenter).sub(sim.origin);   // (a click's one paint, waiting for the window: where it was clicked)
      brushValid = true;
    } else if (painting) {
      // a box's brush stops at its walls; a world's window has none, so beyond it there's no brush
      if (planePoint(tmpV)) { brushCenter.copy(tmpV); brushValid = true; }
    } else if (hover.valid) {
      hoverBrushCenter(brushCenter);
      brushValid = true;
    }
  }
  // (a big map's god view: the brush goes anywhere on the map; the window follows a stroke, which paints once it's there)
  const aimWorld = worldAim();
  if (aimWorld && brushValid && painting) workAt(brushCenter.x + sim.origin.x, brushCenter.z + sim.origin.z);
  if(!mapKind.clampBrush && brushValid && !aimWorld && !inWindow(brushCenter))brushValid=false;
  if (brushValid && mapKind.clampBrush) clampToGrid(brushCenter);
  brush.set({
    visible: brushValid && pointerInside && !uiHover && !eyedropper,
    position: presentationPoint(brushCenter, tmpV).multiplyScalar(scale).add(volume.position),   // (where the view shows it: a presentation effect bends it)
    radius: settings.radius * scale,
    shape: settings.shape,
    color: toolById(settings.tool).color,
  });
  builds?.update({ hover, active: isBuild(settings.tool) && pointerInside && !uiHover && !eyedropper });
}

const clampToGrid = (v) => v.set(THREE.MathUtils.clamp(v.x, 0, sim.g.nx), THREE.MathUtils.clamp(v.y, 0, sim.g.ny), THREE.MathUtils.clamp(v.z, 0, sim.g.nz));
// Where the pointer's ray meets the paint plane (the height a press started at), if in the grid's window.
function planePoint(out) {
  return !!screenPlane(gridRay(), dragCoord - sim.origin.getComponent(dragAxis), out, dragAxis) && (!mapKind.streamed || worldAim() || inWindow(out));   // (bent with the view: Animal Crossing's rolling log)
}

// ---------------------------------------------------------------- TPT's editing tools (src/editing.js)
// TPT's Shift-drag and Ctrl/⌘-drag are shortcuts for the same builder used by
// explicit point-and-click modes, including at the Tool Gun's crosshair.
let shapeDrag = null;   // draft stores world cells, never positions tied to a streamed window
let pendingShape = null; // a whole selection waiting for the streamed window
let builderMode = 'freehand', builderHollow = false;
const BUILDER_NAME = { freehand: 'Freehand', line: 'Line (axis snap)', box: 'Box', hollow: 'Hollow Box' };
const drawModeOf = (e) => {
  const ctrl = e.metaKey || e.ctrlKey;
  return ctrl && e.shiftKey ? 'fill' : ctrl ? 'box' : e.shiftKey ? 'line' : null;
};
// TPT's tools (heat, cool, pressure: DEFAULT_TOOL_*) and particles don't flood fill: they paint as usual
const fills = (tool) => tool >= 0 || tool === ERASE_TOOL || tool === PROP_TOOL;

// Structured voxel modes leave decorations and ray particles in their own
// painting modes, and leave one-click tools and constructions alone.
const isVoxelBrush = t => isBrush(t) && t !== LIGHTNING_TOOL && !isDecoTool(t) && rayKindOfTool(t) === RAY_KIND.NONE;
const gridSize = () => [sim.g.nx, sim.g.ny, sim.g.nz];
function builderBounds() {
  if (worldAim()) return { lo: [0, 0, 0], hi: win.size };
  const lo = sim.origin.toArray();
  return { lo, hi: gridSize().map((n, i) => n + lo[i]) };
}
const containsBounds = (lo, hi, bounds) => lo.every((n, i) => n >= bounds.lo[i] && hi[i] <= bounds.hi[i]);
const cellPoint = cell => cell.map(v => v + 0.5);
const localPoint = point => new THREE.Vector3().fromArray(point).sub(sim.origin);
function shapeAim(inPov) {
  const ray = inPov ? (aimScreenRay() ? povRay : null) : gridRay();
  if (!ray) return null;
  const o = ray.origin.clone().add(sim.origin).toArray(), dir = ray.direction.toArray();
  return { ray: presentation.active ? inverseRay(o, dir, presentation.parameters) : { C: o, B: dir, A: [0, 0, 0] }, dir };
}
function startShape(mode, { secondary = false, pointerId = null } = {}) {
  const tool = secondary ? ERASE_TOOL : settings.tool;
  const carve = tool === ERASE_TOOL || (tool >= 0 && settings.specificDelete);
  if (!hover.valid || (carve && hover.id < 0)) return false;
  const r = builderPress(mode, null, { carve, cell: hover.cell.clone().add(sim.origin).toArray(), face: hover.face });
  if (r.action !== 'start') return false;
  const { draft } = r, povShape = !!pov?.active, aim = shapeAim(povShape);
  if (!aim || !containsBounds(draft.start, draft.start.map(v => v + 1), builderBounds())) return false;
  const reach = draft.start.reduce((n, v, i) => n + (v + 0.5 - aim.ray.C[i]) * aim.dir[i], 0);
  parked = null;
  shapeDrag = { draft, sim, pov: povShape, pointerId, reach: Math.max(1, reach), tool };
  workAt(draft.start[0] + 0.5, draft.start[2] + 0.5);
  builds?.update({ hover, active: false, crosshair: povShape });
  pacer.wake();
  return true;
}
function updateShapeDrag(aim = shapeAim(shapeDrag.pov)) {
  if (!aim) return;
  const d = shapeDrag, { ray, dir } = aim, { draft } = d, { lo, hi } = builderBounds();
  if (!containsBounds(draft.start, draft.start.map(v => v + 1), { lo, hi })) return;
  let input;
  if (draft.phase === 'extrude') {
    input = { depth: builderExtrudeDepth(draft, d.guide, ray, dir) };
  } else if (draft.phase === 'footprint' || d.pointerId != null) {
    // A drag stays on the clicked plane. Explicit Line aims in all three axes.
    const point = builderPlanePoint(ray, draft.axis, draft.plane);
    if (!point) return;
    input = { point };
  } else if (hover.valid) {
    const p = hover.cell.clone().add(sim.origin);
    if (!draft.carve) p.add(faceNormal(hover.face));
    input = { point: cellPoint(p.toArray()) };
  } else {
    // Into open air the same reach follows the aim, allowing an upright line
    // even without an opposite surface (like a freehand Tool Gun pour).
    input = { point: rayPoint(ray, d.reach) };
  }
  d.draft = previewBuilder(draft, input, lo, hi);
}
const ghostA = new THREE.Vector3(), ghostB = new THREE.Vector3(), ghostHalf = new THREE.Vector3();
const toScene = (out, p) => presentationPoint(localPoint(p), out).multiplyScalar(scale).add(volume.position);
function showShapeDrag() {
  const { draft, tool } = shapeDrag, { kind, start, end, hollow } = draft, color = toolById(tool).color;
  if (kind === 'line') {
    brush.setLine({ from: toScene(ghostA, cellPoint(start)), to: toScene(ghostB, cellPoint(end)), radius: lineRadius(settings.radius) * scale, shape: settings.shape, color });
  } else {
    const b = builderBox(draft, settings.radius);
    brush.setBox({ position: toScene(ghostA, b.center), half: ghostHalf.fromArray(b.half).multiplyScalar(scale), color, hollow });
  }
}
function advanceShape(secondary = false) {
  const d = shapeDrag;
  if (!d || d.sim !== sim || d.pov !== !!pov?.active) { shapeDrag = null; return; }
  const aim = secondary ? null : shapeAim(d.pov);
  if (aim) updateShapeDrag(aim);
  if (!aim && !secondary) return;
  const r = builderPress(builderMode, d.draft, { secondary });
  if (r.action === 'cancel') shapeDrag = null;
  else if (r.action === 'extrude') {
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).toArray();
    d.guide = builderExtrudeGuide(d.draft, aim.ray, aim.dir, up);
    d.draft = r.draft;
    d.pointerId = null;
  } else {
    shapeDrag = null;
    finishShape(d);
  }
  pacer.wake();
}
function finishShape({ draft, tool }) {
  if (mp.replica && !mp.isGuest) { mp.guard(); return; }
  const radius = settings.radius, line = draft.kind === 'line';
  const b = line ? boxFromCorners(draft.start, draft.end, radius) : builderBox(draft, radius);
  const stroke = { ...brushStroke(tool), rate: oneShotRate(tool, settings.rate) };
  const bounds = builderBounds();
  if (!containsBounds(b.lo, b.hi, bounds)) { hud.toast('The shape is outside the area you can edit.'); return; }
  if (line) {
    stroke.radius = lineRadius(radius);
    const margin = Math.floor(stroke.radius);
    b.lo = b.lo.map((v, i) => Math.max(bounds.lo[i], v - margin));
    b.hi = b.hi.map((v, i) => Math.min(bounds.hi[i], v + margin));
  } else Object.assign(stroke, { shape: 1, grow: b.grow, shell: draft.hollow ? boxShellThickness(radius) : 0 });
  if (worldAim()) {
    const focus = win.focusForBounds(b.lo, b.hi);
    if (!focus) { hud.toast('This selection won’t fit in one simulation window. Try a smaller shape.'); return; }
    workAt(...focus);
  }
  pendingShape = { sim, draft, stroke, b, at: performance.now() };
  submitShape();
}
function submitShape() {
  const job = pendingShape;
  if (!job) return;
  if (job.sim !== sim) { pendingShape = null; return; }
  const lo = sim.origin.toArray(), hi = gridSize().map((n, i) => n + lo[i]);
  if (sim.nativeTransition || !containsBounds(job.b.lo, job.b.hi, { lo, hi })) {
    if (performance.now() - job.at > WORK_ARRIVAL_MS) { pendingShape = null; hud.toast('The simulation didn’t get to the shape in time. Try again.'); }
    return;
  }
  pendingShape = null;
  const { draft, stroke, b } = job;
  stroke.center = localPoint(draft.kind === 'line' ? cellPoint(draft.start) : b.center);
  if (draft.kind === 'line') stroke.end = localPoint(cellPoint(draft.end));
  if (!mp.isGuest) {
    sim.snapshot(`${toolById(stroke.tool).name} ${draft.kind}`);
    toolbar.setUndoEnabled(true);
  }
  if (paintStroke(stroke) === false) hud.toast('The simulation couldn’t take the shape. Try again.');
}
function shapeReadout(draft = shapeDrag?.draft) {
  const radius = settings.radius;
  const size = !draft ? null : draft.kind === 'line'
    ? draft.start.map((v, i) => Math.abs(v - draft.end[i]) + 2 * radius - 1) : builderBox(draft, radius).size;
  return { mode: BUILDER_NAME[draft ? (draft.hollow ? 'hollow' : draft.kind) : builderMode], size, radius,
    phase: draft?.phase, hollow: draft ? draft.hollow : builderHollow, carving: !!draft?.carve };
}

// Replace mode and specific delete (TPT's REPLACE_MODE and SPECIFIC_DELETE,
// Editing.cpp CreatePartFlags) keep to the target element when one is set
// (TPT's replaceModeSelected). X keeps its meaning with no target: paint over
// anything; with one, only that element is painted over (TPT's replace mode).
const targetOn = () => (settings.replace || settings.specificDelete) && settings.replaceTarget >= 0;
function propValue() {
  const field = propIndex(settings.propField);
  const r = parseProp(field, settings.propText);
  return r.ok ? { field, value: r.value } : null;
}
// A stroke of `tool` with the brush as it is now (its centre is brushCenter's).
function brushStroke(tool) {
  return {
    center: brushCenter, radius: settings.radius, shape: settings.shape, tool, rate: settings.rate, replace: settings.replace,
    filter: targetOn() ? settings.replaceTarget : -1, erase: settings.specificDelete,
    prop: tool === PROP_TOOL ? propValue() : null,
  };
}
const paintStroke = (stroke) => (mp.replica && !mp.isGuest ? undefined : mp.isGuest ? mp.paint(stroke)   // a guest's goes to the host
  : v2Box() && rayKindOfTool(stroke.tool) !== RAY_KIND.NONE ? paintNativeRay(stroke)
    : sim.paint(stroke));
// The held brush's paints this frame. V1 paints it once a frame, before the frame's settings.steps steps
// (tick below); a running V2 box paints it at that rate a game step, whatever ticks the frame runs
// (v2/host.js brushPace): a paint a frame painted less a game step under 60 fps, where a frame runs two
// ticks, and more on a 120 Hz display, where it runs one every other frame. Paused, while V2 builds, a
// guest's (the host paints it) and a particle brush (held per tick, paintNativeRay): once a frame, as V1's.
const strokePace = brushPace();
function brushPaints() {
  if (!strokePainted) strokePace.start();
  const paced = v2Box() && v2Active() && !settings.paused && !mp.isGuest && rayKindOfTool(strokeTool) === RAY_KIND.NONE;
  return paced ? strokePace.frame(ctx.nativeToolSteps * LEGACY_STEPS_PER_TICK, settings.steps) : 1;
}
function paintNativeRay(stroke) {
  physicsV2?.wake();
  // A line or box is one paint of each of its dabs, as V1's (v2/tools.js).
  if (isRayShape(stroke)) return emitNativeRay(sim, stroke);
  // Retain input until a native tick, not one emission per presentation frame.
  nativeRayStroke = { ...stroke, center: stroke.center.clone() };
  return true;
}
// A native tick is LEGACY_STEPS_PER_TICK of V1's steps: the console's beforesim and aftersim
// fire that many times around it, in the order V1's loop fires them around each of its steps
// (below): B A B A B A B, the tick, A (v2/host.js legacyStepHooks). A script counting steps keeps
// V1's rate, and one pairing or alternating them V1's sequence (TPT's event.beforesim / aftersim).
const scriptSteps = legacyStepHooks(() => scripts?.beforeStep(), () => scripts?.afterStep());
function nativeBeforeStep() {
  scriptSteps.before();
  weatherWire.step(ctx, { hz: HOST_HZ });
  sim.flushNativeTools();
  if (nativeRayStroke) emitNativeRay(sim, nativeRayStroke, 1 / HOST_HZ);
  emitHeldNativeRays(sim, 1 / HOST_HZ);   // the guests' held brushes (net/edits.js), per tick as the local one
}
// As the V1 loop runs the hearths' paid draft beside each sim step.
function nativeAfterStep() {
  ctx.industry?.nativeStep();
  scriptSteps.after();
}

function editModeText() {
  const t = ELEMENTS[settings.replaceTarget]?.name;
  if (settings.specificDelete) return t ? `Deleting only ${t}` : 'Specific delete';
  if (settings.replace) return t ? `Replacing only ${t}` : 'Replace mode';
  return null;
}
// One at a time (TPT's GameController::SetReplaceModeFlags): turning one on turns the other off.
function setEditMode(patch) {
  Object.assign(settings, patch);
  if (patch.replace) settings.specificDelete = false;
  if (patch.specificDelete) settings.replace = false;
  dock.sync();
  hud.setEditMode(editModeText());
  save();
}
const EDIT_MODE_TOASTS = {
  replace: ['Replace mode off', 'Replace mode on: paints over anything (Alt+click a tile to keep to one element)'],
  specificDelete: ['Specific delete off', 'Specific delete on: the brush erases anything (Alt+click a tile to keep to one element)'],
};
function toggleEditMode(key) {
  setEditMode({ [key]: !settings[key] });
  hud.toast(settings[key] && settings.replaceTarget >= 0 ? editModeText() : EDIT_MODE_TOASTS[key][+settings[key]]);
}
// The target (TPT's Ctrl+Alt-click on an element button): picking one turns
// replace mode on unless specific delete is; picking it again clears it.
function setTarget(id) {
  const clear = id === settings.replaceTarget || !(id >= 0);
  setEditMode({ replaceTarget: clear ? -1 : id, ...(!clear && !settings.specificDelete ? { replace: true } : {}) });
  hud.toast(clear ? 'No target: replace and delete touch any element' : `${editModeText()}. Alt+click it again to clear`);
}
function targetHovered() {
  if (pointerInside && !uiHover && hover.valid && hover.id > 0) setTarget(hover.id);
  else hud.toast('Point at an element to make it the target');
}
// TPT's Ctrl+P: the Property tool, its window open
function openProp() {
  selectTool(PROP_TOOL);
  dock.openProp();
}

// Ctrl+Shift-click (TPT's DrawFill). An element fills the open air it was
// clicked into (FloodParts fills empty space), up to the top of the brush: in
// 3D open air would fill the sky, so the brush gives the fill a level, the way
// a liquid finds one. With replace mode on it fills over the connected cells of
// what was clicked instead. Erase, specific delete and PROP take the connected
// cells of what was clicked (FloodParts with no element, flood_prop).
const FILL_REFUSED = {
  start: 'Nothing to fill there',
  cap: `Too big to fill at once (over ${FLOOD_MAX_CELLS.toLocaleString()} cells). An element's fill rises to the top of the brush: try a smaller one`,
  edge: 'That runs on past the simulated area: fill something smaller',
  gone: 'The world changed before the fill: try again',
};
function fillAt() {
  if (mp.replica && !mp.isGuest) { mp.guard(); return; }
  if (!hover.valid) { hud.toast('Click a surface to fill from', { kind: 'error' }); return; }
  const tool = settings.tool, st = brushStroke(tool);
  let cell, id, maxY = sim.g.ny - 1;
  if (tool >= 0 && !settings.replace && !settings.specificDelete) {
    if (hoverOnSlice()) { hud.toast('Use Replace to fill an exposed material'); return; }
    cell = hover.cell.clone().add(faceNormal(hover.face));
    id = FILL_AIR;
    maxY = Math.floor(hoverBrushCenter(tmpV).y + settings.radius - 0.5);
  } else {
    cell = hover.cell.clone();
    id = hover.id;
    if (id < 0) { hud.toast(FILL_REFUSED.start, { kind: 'error' }); return; }
    if (st.filter >= 0 && id !== st.filter) { hud.toast(`${editModeText()}: click ${ELEMENTS[st.filter].name} to fill it`); return; }
  }
  if(mapKind.streamed && !inWindow(cell))return;
  const req = { cell: cell.toArray(), id, maxY, stroke: { ...st, rate: oneShotRate(tool, settings.rate) } };
  delete req.stroke.center;
  if (mp.isGuest) { mp.fill(req); return; }
  const revision = sliceRevision;
  runFill(sim, req, { openSides: mapKind.fillOpenSides, valid: () => revision === sliceRevision && !checkpointRestoring(), before: () => { sim.snapshot(`${toolById(tool)?.name ?? 'Flood'} fill`); toolbar.setUndoEnabled(true); } })
    .then((r) => { pacer.wake(); hud.toast(r.error ? FILL_REFUSED[r.error] : `Filled ${r.count.toLocaleString()} cells`, { kind: r.error ? 'error' : 'generic' }); })
    .catch((err) => { console.error('Fill failed', err); hud.toast('The fill failed'); });
}

// Whether the brush shows for `id`: everything but signs, spawners and constructions (lightning's sets its width).
const isBrush = (id) => id !== SIGN_TOOL && !isBuild(id) && !isSpawnerTool(id);

// First person: the brush and the construction ghost only show with the tool gun
// out, at the crosshair (the pick follows it there: requestPick). An element's
// stroke stays at the distance it started at, along the aim, as the god view's
// stays on its drag plane, so a held pour doesn't climb up its own heap toward
// you; a brush tool's (erase, heat) follows the crosshair into what it works on.
function updateGunBrush() {
  const g = sim.g;
  const out = toolGunOut;
  toolGunOut = false;   // the gun says so again next frame (toolGun.aim), while it's in hand
  if (!out) painting = false;
  if (shapeDrag) {
    if (out && toolGunBuilding) { updateShapeDrag(); showShapeDrag(); return; }
    shapeDrag = null;
  }
  const tool = painting ? strokeTool : settings.tool;
  if (out && isBrush(tool)) {
    if (painting && tool >= 0) {
      if (aimScreenRay()) {
        screenAt(povRay, strokeDist, brushCenter);   // (along the displayed aim: the rolling log bends it)
        brushValid = !mapKind.streamed || inWindow(brushCenter);
      }
    } else if (hover.valid) {
      hoverBrushCenter(brushCenter, tool);
      brushValid = true;
    }
  }
  if(!mapKind.clampBrush && brushValid && !inWindow(brushCenter))brushValid=false;
  if (brushValid && mapKind.clampBrush) {
    brushCenter.x = THREE.MathUtils.clamp(brushCenter.x, 0, g.nx);
    brushCenter.y = THREE.MathUtils.clamp(brushCenter.y, 0, g.ny);
    brushCenter.z = THREE.MathUtils.clamp(brushCenter.z, 0, g.nz);
  }
  brush.set({
    visible: brushValid,
    position: presentationPoint(brushCenter, tmpV).multiplyScalar(scale).add(volume.position),   // (where the view shows it: a presentation effect bends it)
    radius: settings.radius * scale,
    shape: settings.shape,
    color: toolById(tool).color,
  });
  builds?.update({ hover, active: out && isBuild(settings.tool), crosshair: true });
}

// ---------------------------------------------------------------- UI
let uiHover = false;
let eyedropper = false; // armed by the dock's Eyedropper or by I away from any element
createBrand();
const card = createCard();
const elementInspector = createElementInspector();
let savedScenePlaques = null;
const hud = createHud({ onTogglePause: () => setPaused(!settings.paused) });
hud.setPaused(settings.paused);
const help = createHelp(() => help.setOpen(false));

function accentFor(hex) {
  // very dark elements (smoke, gunpowder) would vanish as an accent on a dark UI
  const l = luminance(hex);
  if (l > 0.06) return hex;
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * 0.55).toString(16).padStart(2, '0');
  return `#${mix((n >> 16) & 255)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
}

// the last element or tool picked, for leaving a construction's options
let lastPaintTool = E.SAND;
// Warm air / Cool air (elements.js AMB_HEAT, AMB_COOL) paint the air's own temperature, which ambient heat off holds
// at ambient (TPT's AMBP and AMBM do nothing with its ambient heat off): while one is the tool, ambient heat is on
// (picked: here, with TPT's toast; a new scene's modes: resetSimModes). simModes.js says why it starts off.
function airHeatToolPicked(id = settings.tool) { const key = toolById(id)?.key; return key === 'AMB_HEAT' || key === 'AMB_COOL'; }
function selectTool(id) {
  setEyedropper(false);
  // a tool whose subsystem isn't ported yet stays greyed out (src/wire)
  const needs = toolWire(id);
  if (needs && !wire(needs)) {
    hud.toast(notYet(toolById(id)?.name ?? 'That tool'), { kind: 'error' });
    if (!toolById(settings.tool) || (toolWire(settings.tool) && !wire(toolWire(settings.tool)))) selectTool(DEFAULTS.tool);
    return;
  }
  const wand = wandPresetForTool(id);
  if (wand) {
    pov?.equipWand(wand).catch((err) => { console.error('Wand equip failed', err); hud.toast('Could not equip this wand. Try entering first person with V.'); });
    return;   // Never save or send starter IDs to the paint shader.
  }
  if (!isBuild(id)) lastPaintTool = id;
  if (sim && airHeatToolPicked(id) && !settings.ambientHeat) setSimMode('ambientHeat', true, true);
  if (isDecoTool(id) && sim) wire('deco')?.prepare(ctx);   // its passes compile while the colour is picked (src/deco.js)
  if (id !== settings.tool) shapeDrag = parked = null;
  settings.tool = id;
  const it = toolById(id);
  const accent = accentFor(it.color);
  document.documentElement.style.setProperty('--accent', accent);
  document.documentElement.style.setProperty('--accent-ink', inkFor(accent));
  card.show(id);
  dock.sync();
  save();
}

// A first-person tool from the palette's Tools group (GMod's spawn menu): every
// tool is carried (inventory.js), so it goes in hand, now in first person or at the next drop-in.
function giveGear(id) {
  if (!wire('pov')) { hud.toast(notYet(toolById(id)?.name ?? 'That tool'), { kind: 'error' }); return; }
  const it = toolById(id);
  const g = gearByKey(it.gear);
  inventory.give(g.key);
  const slot = `key ${g.slot + 1} (${SLOTS[g.slot]})`;
  if (pov?.active) {
    pov.closeMenu();
    hud.toast(`${it.name}: ${slot}`);
  } else hud.toast(`${it.name} is in your tools: press ${label(KEYS.firstPerson)}, then ${slot}`);
}

// Anything else picked from the spawn menu in first person loads the tool gun
// (toolGun below) and puts it in hand, as Garry's Mod's Q menu does with a tool.
function loadToolGun() {
  const it = toolById(settings.tool), g = gearByKey('TOOLGUN');
  inventory.give(g.key);
  pov.closeMenu();
  hud.toast(`${it.name} in the ${g.name}: left-click spawns, right-click erases (key ${g.slot + 1})`);
}

// Closing a construction's options goes back to the last element or tool.
function leaveBuild() { if (isBuild(settings.tool)) selectTool(lastPaintTool); }

let menuPick = null;   // the spawn menu's last pick: Q in first person opens the menu where it was left
const dock = createDock({
  settings,
  onSelect: (id) => {
    menuPick = id;
    if (isGearTool(id)) giveGear(id);
    else {
      selectTool(id);
      if (pov?.active && !wandPresetForTool(id)) loadToolGun();
    }
  },
  onBrushChange: (patch) => {
    if ('replace' in patch || 'specificDelete' in patch || 'replaceTarget' in patch) setEditMode(patch);
    else { Object.assign(settings, patch); dock.sync(); save(); }
  },
  onHover: (id) => card.show(id ?? settings.tool),
  onEyedropper: () => setEyedropper(!eyedropper),
  onDecoToggle: () => toggleDeco(),
  onTarget: setTarget,
  onLayout: () => save(),
});
hud.setEditMode(editModeText());

// TPT's Ctrl+B: draw decoration or not (src/wire/deco.js)
function toggleDeco() {
  const d = wire('deco');
  if (d) d.toggle(ctx);
  else hud.toast(notYet('Decoration'), { kind: 'error' });
}

// Eyedropper: the next click on the scene selects whatever element it lands on.
function setEyedropper(on) {
  eyedropper = on;
  document.body.classList.toggle('eyedropper', on);
  dock.setEyedropper(on);
}
function pickHovered() {
  if (!(hover.valid && hover.id > 0)) return false;
  selectTool(hover.id);
  hud.toast(`Picked ${ELEMENTS[hover.id].name}`);
  return true;
}

const actions = {
  togglePause: () => setPaused(!settings.paused),
  toggleIndustryBuild: () => ctx.industry?.toggle(),
  slice: () => changeSlice('cycle'),
  sliceFlip: () => changeSlice('flip'),
  sliceDepth: (coord) => changeSlice('depth', coord),
  saveCheckpoint: () => playtestCheckpoint('save'),
  resetCheckpoint: () => playtestCheckpoint('reset'),
  undo,
  // (in a world, over where the camera is looking: home is wherever you are)
  resetCamera: () => {
    if (mapKind.streamed) homeOver(controls.target.x / scale + anchor.x, controls.target.z / scale + anchor.y);
    rig.reset();
    hud.toast('Camera reset');
  },
  screenshot: () => { wantShot = true; pacer.wake(); },
  saveGame: () => saveGame(),
  // the map menu on its Saves list (Garry's Mod's Saves; ⌘O)
  openSaves: () => { painting = false; launch.openMenu?.({ saves: true }); },
  firstPerson: () => {
    painting = false;
    shapeDrag = null;
    if (!wire('pov')) { hud.toast(notYet('First person'), { kind: 'error' }); return; }
    pov?.toggle();
  },
  // 'god' leaves the walking body; 'first' / 'third' drops in, or switches the camera if already in
  setCamera: (id) => {
    if (!wire('pov')) { if (id !== 'god') hud.toast(notYet('First and third person'), { kind: 'error' }); return; }
    if (!pov) { hud.toast('Your body is still loading'); return; }
    if (id === 'god') { if (camState() !== 'god') pov.exit(); return; }
    pov.camera.third = id === 'third';
    if (camState() === 'god') { painting = false; pov.enter(); }
  },
  toggleSettings: () => setSettingsOpen(!settingsPanel.isOpen),
  openShaders: () => setShadersOpen(!shaderPanel.isOpen),
  toggleHelp: () => {
    const open = !help.isOpen;
    if (open) { setSettingsOpen(false); setShadersOpen(false); }
    help.setOpen(open);
  },
  // the start menu over the game (src/main.js), the way Garry's Mod's Esc brings up its menu
  openMenu: () => { painting = false; launch.openMenu?.(); },
  setView,
  renderThumb,
};
// (greyed out until their subsystems are ported: src/wire)
const toolbar = createToolbar({ actions, available: { camera: !!wire('pov'), saves: !!wire('saves') } });
// Tab held: Garry's Mod's scoreboard (ui/scoreboard.js), in the body and in the god view, while
// you're on the world: with the mouse held by the body, or nothing focused (a click on the world
// lets go of the controls: press). With a control or a dialog focused, Tab moves through them.
const scoreboard = createScoreboard({
  wantsTab() {
    if (isTyping() || pov?.editingWand) return false;
    const a = document.activeElement;
    return !!pov?.locked || !a || a === document.body || a === canvas;
  },
  map: () => mapOf(settings)?.name ?? null,
  match: () => pov?.game?.scoreboard?.() ?? null,
  session: () => mp.players,
  dead: () => !!(pov?.active && pov.player?.dead),
});

// The Speed slider stores V1's steps a frame (settings.steps, 1 to 12) and shows the game's speed they
// give, 1× at the default: V2 runs settings.steps / DEFAULTS.steps × HOST_HZ ticks a second (v2/host.js
// frameTicks), V1 that share of its 4 steps a 60 Hz frame. It showed the steps as "n×" under a "steps
// per frame" label: under V2, which ticks on game time whatever the frame rate, its "1×" was 0.25×.
const fmtSpeed = (v) => `${+(v / DEFAULTS.steps).toFixed(2)}×`;
// the drawer's Map row: the map's name and size, and Change map (the start menu)
function mapRow() {
  const name = h('span.map-name'), tag = h('span.map-tag');
  const change = h('button.btn', { type: 'button', text: 'Change map', on: { click: () => { setSettingsOpen(false); actions.openMenu(); } } });
  const sync = () => {
    const m = mapOf(settings);
    name.textContent = m?.name ?? 'Custom';
    // (a box at a size its map isn't, from an old save or a link: the grid's own)
    tag.textContent = m && (kindOfMap(m).streamed || settings.size === m.size) ? sizeTag(m) : dimsName(SIZES[settings.size] ?? []);
  };
  return { type: 'custom', el: h('div.map-row', {}, name, tag, change), sync };
}
const fmtTime = (v) => `${Math.floor(v)}:${String(Math.round((v % 1) * 60)).padStart(2, '0')}`;
function waveDemoRow() {
  let busy = false;
  const note = h('p.row-note');
  const buttons = [['shore', 'Create shore wave'], ['ocean', 'Create offshore wave']].map(([kind, text]) =>
    h('button', { type: 'button', text, on: { click: async () => {
      if (busy) return;
      busy = true; sync();
      try {
        const made = await seedWaveDemo(win, kind);
        if (made) {
          setSettingsOpen(false);
          hud.toast(settings.paused ? 'Wave created. Unpause to let it move.' : 'Wave created. Undo restores the water.');
          wakeLoop();
        } else hud.toast('Move into sea water and try again.');
      } catch (error) {
        console.error('Wave demo:', error);
        hud.toast('Could not create the wave.');
      } finally { busy = false; sync(); }
    } } }));
  const sync = () => {
    const why = mp.isGuest ? 'The host controls the water.'
      : !win?.loaded || !(win.P.sea > 0) ? 'Requires a world with an ocean.' : '';
    buttons.forEach(button => { button.disabled = busy || !!why; });
    note.textContent = busy ? 'Preparing wave…' : why || 'One-shot physical waves, not automatic swells. Changes water volume; supports Undo. Use offshore waves in open sea.';
  };
  return { type: 'custom', el: h('div', {}, h('div.seg', { role: 'group', 'aria-label': 'Create a physical wave' }, buttons), note), sync };
}
const shaderPanel = createShaderPicker({
  settings, views: VIEWS, renderThumb, warmThumb, onChange: setView,
  // (baked in Sandbox's look: Cruelty Squad restyles the material views, so its cards render live)
  thumbUrl: (id) => (selectedMode === 'crueltySquad' ? null : viewPreviewUrl(mapOf(settings)?.key, viewKeyOf(id))),
  onClose: () => setShadersOpen(false), trigger: toolbar.shaderButton,
});
const settingsPanel = createSettings({
  settings,
  onClose: () => setSettingsOpen(false),
  // Sections and their rows run from most to least reached-for; keep that order when adding settings.
  sections: [
    { title: 'Game', rows: [
      { type: 'custom', el: h('div.settings-actions', {},
        h('button.btn', { type: 'button', text: 'Save game', title: 'Save game (⌘S)',
          disabled: !wire('saves'), on: { click: actions.saveGame } }),
        h('button.btn', { type: 'button', text: 'Keyboard shortcuts', title: 'Keyboard shortcuts (?)',
          on: { click: actions.toggleHelp } })) },
    ] },
    // the map playing (maps.js: a scene at its own size); the start menu changes it
    { title: 'Map', rows: [mapRow()] },
    { title: 'Simulation', rows: [
      waveDemoRow(),
      { type: 'slider', key: 'steps', label: 'Speed', min: 1, max: 12, step: 1, def: DEFAULTS.steps, fmt: fmtSpeed, onChange: save },
      { type: 'slider', key: 'gravity', label: 'Gravity', min: 0, max: 0.06, step: 0.005, def: DEFAULTS.gravity,
        fmt: (v) => `${(v / DEFAULTS.gravity).toFixed(1)} g`, onChange: () => { applyGravity(); save(); } },
      // TPT's Simulation Options: gravity, air, ambient heat and edge modes (simModes.js)
      ...simModeRows({ change: setSimMode, locked: simModeLock }),
    ] },
    // a cost lever too: sim work grows with cells, ray marching with the grid's span
    weatherSection(weather, { enabled: () => (!mapKind.streamed || win.loaded) && !mp.isGuest }),   // every map: a box's too (wire/weather.js)
    { title: 'Lighting', rows: [
      // the day is held at this hour (DAY.running)
      { type: 'slider', key: 'time', label: 'Time of day', min: 0, max: HOURS - TIME_STEP, step: TIME_STEP, def: DAY.startPhase * HOURS,
        fmt: fmtTime, onChange: (v) => { day.clock = phaseSteps(v / HOURS); updateSun(); } },
      // each costs GPU time; turning one off restores the softer probe-only light
      // (Reflections and Light bending: the user asked for these two switches, 2026-10-24; Off
      // shows the environment in place of a traced reflection and looks straight through water
      // and glass with a small nudge in place of bending the ray: gfx/liquid.js reflectDefer, opticsBend)
      ...[['nearGI', 'Contact Shadows'], ['glowLights', 'Lava Lights'], ['caustics', 'Caustics'],
        ['reflections', 'Reflections'], ['bending', 'Light bending']]
        .map(([key, label]) => ({ type: 'seg', key, options: [[true, `${label}: On`], [false, 'Off']],
          onChange: (v) => { settings[key] = v; save(); } })),
    ] },
    // the scene renders at a share of the screen's pixels and TAA rebuilds full detail over frames
    { title: 'Upscaling', rows: [
      { type: 'seg', key: 'upscale', options: [['native', 'Off'], ['quality', 'Quality'], ['balanced', 'Balanced'], ['performance', 'Fast']],
        onChange: (v) => { settings.upscale = v; save(); } },
    ] },
    // each switch shows its measured cost; expensive ones start off (gfx/detail.js)
    // Balanced = each feature's cost-tier default; Customize has a switch per feature with its cost (gfx/detail.js)
    ...(DETAIL.length ? [{ title: 'Detail up close', rows: detailRows(settings, () => { applyDetail(); save(); }) }] : []),
    { title: 'Camera', rows: [
      { type: 'slider', key: 'camSpeed', label: 'Move speed (WASD)', min: CAM_SPEED_MIN, max: CAM_SPEED_MAX, step: CAM_SPEED_STEP, def: DEFAULTS.camSpeed,
        fmt: (v) => `${v.toFixed(2)}×`, onChange: (v) => { rig.setSpeed(v); save(); } },
    ] },
    // The body you see in third person and when you die. The wizards wear a hat;
    // the third body is the same guy with a marker-drawn paper bag over his head.
    { title: 'Character body', rows: [
      // Either row sets the gender, and the other follows it (pov/character.js bodiesFor).
      { type: 'seg', key: 'character', options: [['real', 'Male wizard'], ['woman', 'Female wizard'], ['stick', 'Paper bag']],
        onChange: (v) => { settings.character = v; setGender(genderOf(v)); } },
      { type: 'seg', key: 'villageCharacter', options: [['boy', 'Animal Crossing: Boy'], ['girl', 'Girl']],
        onChange: (v) => setGender(v === 'girl' ? 'female' : 'male') },
      { type: 'custom', el: h('p.row-note', { text: 'Changes your body and first-person arms.' }) },
    ] },
    { title: 'First-person controls', rows: [
      // named as Minecraft names them
      { type: 'slider', key: 'sensitivity', label: 'Mouse Sensitivity', min: SENSITIVITY_RANGE[0], max: SENSITIVITY_RANGE[1], step: 0.05,
        def: DEFAULTS.sensitivity, fmt: (v) => `${Math.round(v * 100)}%`, onChange: save },
      { type: 'slider', key: 'povFov', label: 'FOV', min: POV_FOV_RANGE[0], max: POV_FOV_RANGE[1], step: 1,
        def: DEFAULTS.povFov, fmt: (v) => `${v}`, onChange: save },
      { type: 'seg', key: 'viewBobbing', options: [[true, 'View Bobbing: On'], [false, 'Off']],
        onChange: (v) => { settings.viewBobbing = v; save(); } },
      { type: 'seg', key: 'sprintMode', options: [['hold', 'Sprint: Hold'], ['toggle', 'Toggle']],
        onChange: (v) => { settings.sprintMode = v; save(); } },
      { type: 'seg', key: 'sprintBlur', options: [[true, 'Sprint Blur: On'], [false, 'Off']],
        onChange: (v) => { settings.sprintBlur = v; save(); } },
      { type: 'seg', key: 'sprintMusic', options: [[true, 'Sprint Music: On'], [false, 'Off']],
        onChange: (v) => { settings.sprintMusic = v; save(); } },
    ] },
    ...(accountsEnabled ? [accountSection({ toast: (text, opts) => hud.toast(text, opts) })] : []),
    // for working on the app itself (the frame loop applies it)
    { title: 'Developer', rows: [
      { type: 'seg', key: 'profiler', options: [[false, 'Profiler off'], [true, 'Profiler on']],
        onChange: (v) => { settings.profiler = storedProfiler = v; save(); } },
    ] },
  ],
  footer: [['Reset all settings', resetSettings]],
});

// Close-up detail features compile in only when switched on (gfx/detail.js), one
// variant on every map (each feature fades itself out by its own footprint rule).
// The shadow map sees every switched-on feature.
let detailVersion = 0;
// Pending material views retain the last complete variant (readyVolumeView).
// At initial load without one, coldShader reports the wait; readiness wakes the loop.
const coldShader = createColdShaderGuard(() => { hud.toast('Loading something cool, please be patient'); launch.progress?.('cold'); });
function applyDetail() {
  for (const w of live) w.detail?.(ctx);   // whitewater's per-step field (src/wire/foam.js)
  detailVersion++;   // the shadow map is a derived pass: redo it
  post.reset();
}

// Accounts: take the session the relay just sent back (#tpt3d_session=…) and say how it went
const signInResult = finishSignIn();
if (signInResult.error) hud.toast(signInResult.error);
account().then((user) => { if (signInResult.signedIn && user) hud.toast(`Signed in as ${user.name}`); });
// The player's gender (pov/character.js) and the bodies it wears, kept with the settings.
function setGender(gender) {
  Object.assign(settings, bodiesFor(gender, settings.character));
  save();
  pacer.wake();
}

function resetSettings() {
  weather.reset();
  const keep = { size: settings.size, preset: settings.preset, scene: settings.scene, tool: settings.tool, paused: settings.paused, spawnBar: settings.spawnBar, dockCollapsed: settings.dockCollapsed,
    ...bodiesFor(settings.gender) };   // the player's own gender stays
  Object.assign(settings, DEFAULTS, keep);
  applyGravity();
  rig.setSpeed(settings.camSpeed);
  applyDetail();
  dock.sync();
  hud.setPaused(settings.paused);
  settingsPanel.sync();
  shaderPanel.sync();
  hud.setEditMode(editModeText());
  save();
  hud.toast('Settings reset', { kind: 'cleanup' });
}

// Simulation modes (simModes.js): options of the world playing, so the host's
// alone; a fresh scene starts them over at their defaults, or its map's.
function setSimMode(key, v, toast = false) {
  if (mp.guard()) return;
  if (simModeLock(key)) { hud.toast(simModeLock(key)); return; }
  settings[key] = v;
  applySimModes(sim, settings);
  settingsPanel.sync();
  if (toast) hud.toast(modeToast[key](settings[key]));
}
function simModeLock(key) {
  if (mp.isGuest) return 'The host sets these';
  // A World's grid is a window, so its edges are the world's interior, not the map's
  // boundary; void/loop there would delete or wrap terrain the player can walk to (mapKind.js edgeMode).
  if (key === 'edgeMode' && mapKind.edgeMode !== null) return 'World\'s edges stay solid: past them is the rest of the island, not the void';
  return false;
}
// a world's modes, all at once (a map's; a saved world's, after its scene has loaded)
function setSimModes(modes) {
  Object.assign(settings, sanitizeModes(modes));
  applySimModes(sim, settings);
  settingsPanel.sync();
}
function resetSimModes() { setSimModes({ ...SIM_MODE_DEFAULTS, ...mapOf(settings)?.modes, ...(airHeatToolPicked() ? { ambientHeat: true } : null) }); }

function setSettingsOpen(v) {
  if (v) shaderPanel.setOpen(false);
  settingsPanel.setOpen(v);
  toolbar.setSettingsOpen(v);
}

function setShadersOpen(v) {
  if (v) setSettingsOpen(false);
  shaderPanel.setOpen(v);
}

function setPaused(p) {
  if (mp.guard()) return;
  settings.paused = p;
  hud.setPaused(settings.paused);
}

// A view (src/views.js) builds on first use. Settings/UI select it now, but
// material presentation keeps its complete predecessor until the new pipelines
// are ready; its history and GI reset when the rendered view actually switches.
function setView(id) {
  if (!VIEWS.some((v) => v.id === id)) return;
  if (settings.view !== id && !(isMaterialView(settings.view) && isMaterialView(id))) {
    post.reset();
    meshFrames.drop();
    sim.resetGI();
  }
  settings.view = id;
  setBlocks(plainView(id));
  prepareGI();
  const key = viewKeyOf(id);
  if (!blocksOn && windowShadows(key, !!warpNow()?.k) && vol.shadowState === 'idle') vol.shadowReady().then(() => pacer.wake(), () => {});
  settingsPanel.sync();
  shaderPanel.sync();
  hud.setLegend(VIEWS.find((v) => v.id === id));
  save();
}

// The blocks renderer on or off (setView: on in the Plain view). Off again,
// the derived passes it skipped rebuild every brick.
function setBlocks(on) {
  on = !!on;
  if (on === blocksOn || graphicsFailure) return;
  blocksOn = on;
  if (on) {
    blocks = createBlocks(gpu, sim, { world: mapKind.streamed });
    blocks.ready.then(() => pacer.wake(), () => {});
  } else {
    blocks?.dispose();
    blocks = null;
    sim.changedAll = true;
  }
  post.reset();
  pacer.wake();
}

async function undo() {
  if (ctx.descent?.terrainPending || checkpointRestoring()) return; // DOM shortcuts must not mutate a multi-slab terrain snapshot.
  if (selectedMode === 'factory') { hud.toast('Use Build → Dismantle to remove machines.'); return; }
  if (ctx.industry?.pending) { hud.toast('Wait for the machine transfer before undoing.'); return; }
  if (ctx.electronics?.pending) { hud.toast('Wait for the control interaction before undoing.'); return; }
  if (mp.guard()) return;
  const entry = sim.history?.at(-1), { note, label } = entry ?? {};
  const shrine = note?.shrine;
  let restored;
  try { restored = await sim.undo(); } catch (error) { hud.toast(error.message, { kind: 'error' }); return; }
  if (restored) {
    if (entry && 'edgeSea' in entry) boxSea = entry.edgeSea;   // (a box's: the sea past its walls when it was taken, build)
    if (shrine) perkOrbs?.removeShrine(shrine);
    if (note?.scene || note?.industry || note?.scenePlaques) clearCheckpoint();
    if (note?.scene) wire('saves')?.restoreSceneExtras(ctx, note.scene);   // a loaded save taken back: the box's signs, spawners and orbs too
    if (note?.perkOrbs) {
      settings.preset = note.preset;
      savedScenePlaques = note.scenePlaques;
      if (note.industry) ctx.industry?.fromJSON(note.industry);
      perkOrbs?.fromJSON(note.perkOrbs, { preserveShrineIds: true });
      save();
    }
    pov?.worldReplaced();
    hud.toast(label ? `Undone ${label}` : 'Undone', { kind: 'undo' });   // Garry's Mod's "Undone Prop": it names what was undone
    if (!note?.scene && !note?.industry && ctx.industry?.state.devices.length) hud.toast('Terrain restored; machine placements are unchanged.');
  }
  // (a world's window moved off all of it: it's kept for when the window comes back)
  else hud.toast(sim.canUndo ? 'Too far away to undo that: go back to it first' : 'Nothing to undo', { kind: 'error' });
  toolbar.setUndoEnabled(sim.canUndo);
}

// ---------------------------------------------------------------- playtest controls
function changeSlice(action, coord) {
  if (!sim || checkpointRestoring()) return;
  if (action === 'depth' && !Number.isFinite(coord)) return;
  const size = win?.size ?? [sim.g.nx, sim.g.ny, sim.g.nz];
  if (action === 'cycle') {
    if (cutaway.enabled && cutaway.axis === 2) cutaway = newCutaway();
    else {
      const axis = cutaway.enabled ? cutaway.axis + 1 : 0;
      const origin = sim.origin.getComponent(axis);
      const span = [sim.g.nx, sim.g.ny, sim.g.nz][axis];
      const aim = hover.valid ? hover.cell.getComponent(axis) + origin : origin + span / 2;
      // Open on the work, and remove the side toward the current eye.
      const depth = Math.max(1, Math.min(size[axis] - 1, Math.round(aim)));
      const eye = camera.position.clone().applyMatrix4(invVolume.copy(volume.matrixWorld).invert()).getComponent(axis) + origin;
      cutaway = { enabled: true, axis, sign: eye >= depth ? 1 : -1, coord: depth };
    }
  } else if (!cutaway.enabled) return;
  else if (action === 'flip') cutaway.sign *= -1;
  else {
    const depth = Math.max(1, Math.min(size[cutaway.axis] - 1, Math.round(coord)));
    if (depth === cutaway.coord) return;
    cutaway.coord = depth;
  }
  toolbar.setSlice(cutaway, size[cutaway.axis]);
  invalidateScreenPicks();
  meshFrames.drop(); post.reset(); pacer.wake();
}
function invalidateScreenPicks() {
  sliceRevision++; hover.valid = false; pointerPickDirty = true;
  painting = false; parked = heldCenter = shapeDrag = pendingShape = null;
}
function clearCheckpoint() { checkpoint.clear(); }
async function playtestCheckpoint(action) {
  if (!wire('saves') || !sim || checkpoint.state.busy || ctx.descent?.terrainPending) return;
  // A checkpoint rewinds the whole playtest; it is not a network undo.
  if (mp.role !== 'solo' || mp.replica) { hud.toast('Checkpoints are for solo play'); return; }
  if (action === 'reset') {
    if (!checkpoint.state.ready) { hud.toast('No checkpoint saved'); return; }
    invalidateScreenPicks(); stepOnce = false; workFocus = null;
  }
  try {
    if (await checkpoint[action]()) hud.toast(action === 'save' ? 'Checkpoint saved' : 'Reset to checkpoint');
  } catch (error) { hud.toast(error.message, { kind: 'error' }); }
}

// ---------------------------------------------------------------- saves (src/wire/saves.js)
// ⌘S or the toolbar's Save keeps the game in the Saves list; the map menu's
// Saves (Esc, ⌘O) loads one. Resolves to the save's meta, or null.
function saveGame(name) {
  const s = wire('saves');
  if (!s) { hud.toast(notYet('Saves'), { kind: 'error' }); return Promise.resolve(null); }
  return s.saveGame(ctx, name);
}
// Load a save: a local save's id, or a save file's bytes. Resolves to whether it loaded.
function openSave(what) {
  if (checkpointRestoring()) return Promise.resolve(false);
  const s = wire('saves');
  if (!s) { hud.toast(notYet('Loading a save'), { kind: 'error' }); return Promise.resolve(false); }
  return s.openSave(ctx, what);
}

// UI elements shouldn't show the brush or receive paint
for (const el of document.querySelectorAll('.panel, .dock-tab')) {
  el.addEventListener('pointerenter', () => { uiHover = true; });
  el.addEventListener('pointerleave', () => { uiHover = false; });
}

// ---------------------------------------------------------------- thumbnails for the views menu
// A still of the current scene in each view (post.renderStill: no TAA, the
// last adaptation, its alpha kept) into a 320×200 target, read back, made
// straight (un-premultiplied) and put on the card's canvas (F5). A view not
// drawn yet this session builds its pipeline first: the menu is its first use.
const thumbCam = useWebGPUCamera(new THREE.PerspectiveCamera());
let thumbTarget = null;
// `build: false` (a card showing its kept still, ui/thumbCache.js) skips a view whose shader isn't
// built yet instead of building it: resolves false at once.
async function renderThumb(viewId, out, { build = true } = {}) {
  if (graphicsFailure || !coreReady) return false;
  const view = viewKeyOf(viewId), detail = isMaterialView(view) ? detailDefines(settings) : {};
  // (Plain is the blocks renderer's, which only the Plain view keeps: from another view its card stays
  // blank; the volume's views from Plain draw the bricks as they were when Plain began)
  const v = vol, format = v.format, b = view === 'plain' ? blocks : null;
  if (view === 'plain' && !b) return false;
  const wv = worldView?.draws(view) ? worldView : null;   // (material views: the same renderer as a frame)
  let meshKinds;
  const built = wv ? wv.pipeline(view, detail, 'manual').state === 'ready' : v.viewBuilt(view, detail);
  const shadows = viewShadows(view) && !wv;   // (the march's are L's: windowShadows)
  if (!build && !b && !(built && (!shadows || v.shadowState === 'ready'))) return false;
  await (b ? b.ready : Promise.all([wv ? wv.pipeline(view, detail).ready : v.viewReady(view, detail), ...(shadows ? [v.shadowReady()] : [])]));
  if (graphicsFailure || v !== vol || format !== v.format || (b && b !== blocks)) return false;
  thumbTarget ??= gpu.createTexture({
    label: 'view thumbnail', size: THUMB_SIZE, format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  thumbCam.copy(camera, false);   // not its children (the POV viewmodel)
  thumbCam.aspect = THUMB_SIZE[0] / THUMB_SIZE[1];
  useWebGPUCamera(thumbCam);
  const rawWas = post.settings.raw;
  const crueltyWas = post.settings.cruelty;
  post.settings.raw = view === 'plain' ? false : !isMaterialView(view);
  post.settings.cruelty = selectedMode === 'crueltySquad' && isMaterialView(view);
  try {
    // flat, as main's stills are: a presentation effect is the play view's (gfx/presentation.js neutral)
    const drawStill = () => presentation.neutral(() => post.renderStill({
      prepare() { const fv = frameValues(thumbCam, viewId, [0, 0]); const written = writeFrameUniforms(gpu, fv); wv?.writeUniforms(fv, written); frameBoxed = marchBoxed(view, false); },
      compute() { if (wv?.fastRaster && !b) wv.update(gpu.frame, { boxes: null, camera: thumbCam, sun: SUN }); },
      // the meshes too, as a frame draws them (the stills' target is post's still one)
      opaque: (p) => {
        meshKinds = collectThreeMeshes(thumbCam);
        const drew = threeMeshes(p, false, thumbCam, true, meshKinds);
        if (drew && !b && !wv?.fastRaster) cut.capture(p.sceneTarget.depth);
        if (wv && !b) worldPrepass(p, view, detail, null, drew);   // (as a frame records it)
        return wv?.fastRaster ? drew : farPass(p, drew, view, false);
      },
      draw(rp, p) {
        const raster = wv?.rasterPrepared;
        const lit = mapKind.boxFrame && isMaterialView(view), sea = lit ? boxSeaParams() : null;   // the sea past its walls
        if (!raster) drawSkyFor(rp, view, sea);
        if (mapKind.boxFrame && !raster) overlays.drawGrid(rp, { model: floorGrid.matrixWorld, opacity: 1, lit, sea });
        if (b) {
          b.drawOpaque(rp, { marchNear: pov?.marchNear ?? 0, floor: mapKind.boxFrame });
          b.drawTranslucent(rp, { marchNear: pov?.marchNear ?? 0 });
        } else (wv ?? vol).draw(rp, { view, detail, meshDepth: prepassed ? null : cut.take(), inSize: p.inSize, marchNear: pov?.marchNear ?? 0, aerCopy: 0, boxed: frameBoxed, cut: frameCut });
        prepassed = false;
        if (mapKind.boxFrame && raster) overlays.drawGrid(rp, { model: floorGrid.matrixWorld, opacity: 1, lit, sea });
        if (mapKind.boxFrame) overlays.drawEdges(rp, { size: [sim.g.nx, sim.g.ny, sim.g.nz], lit });
      },
      meshes: (p) => { threeMeshes(p, true, thumbCam, false, meshKinds); },
    }, thumbCam, thumbTarget));
    drawStill();
  } finally {
    post.settings.raw = rawWas;
    post.settings.cruelty = crueltyWas;
  }
  const px = await gpu.readback.texture(thumbTarget);
  const [w, hgt] = THUMB_SIZE;
  const ctx2d = out.getContext('2d');
  const img = ctx2d.createImageData(w, hgt);
  // un-premultiply (rows are top down already: F4)
  for (let i = 0; i < w * hgt * 4; i += 4) {
    const a = px[i + 3] / 255 || 1;
    img.data[i] = Math.min(255, px[i] / a);
    img.data[i + 1] = Math.min(255, px[i + 1] / a);
    img.data[i + 2] = Math.min(255, px[i + 2] / a);
    img.data[i + 3] = px[i + 3];
  }
  ctx2d.putImageData(img, 0, 0);
  out.dataset.rendered = '1';
  return true;
}

// The pipeline a view draws with, built now: the world march's for the material views (gfx/worldView.js),
// the box's for the data views and the rolling log's curved variant.
function viewReadyOf(view, detail, curved = false) {
  return worldView?.draws(view, curved) ? worldView.pipeline(view, detail).ready : vol.viewReady(view, detail, curved);
}

// Starts building a view's shader for its card (the Shaders menu builds every card's at once,
// not one after another as each card's turn comes).
function warmThumb(viewId) {
  if (graphicsFailure || !coreReady) return;
  const view = viewKeyOf(viewId), detail = isMaterialView(view) ? detailDefines(settings) : {};
  if (view === 'plain' || !vol) return;
  viewReadyOf(view, detail).catch(() => {});
  if (viewShadows(view)) vol.shadowReady().catch(() => {});
}

// ---------------------------------------------------------------- input
const canvasEl = canvas;
const canEraseClick = () => !checkpointRestoring() && !pov?.active && selectedMode !== 'factory' && !ctx.industry?.building
  && !signs?.editing && !painting && !pendingShape;
// A grid cell's centre in the scene, where the view shows it.
const cellInScene = (cell) => presentationPoint(cell.clone().addScalar(0.5)).applyMatrix4(volume.matrixWorld);
// The wheel with the right button held steps the god view's fly speed (the Camera section's
// Move speed), Unreal's viewport camera speed, and says it a moment.
let speedToast = null;
function stepFlySpeed(notches) {
  const v = THREE.MathUtils.clamp(Math.round(settings.camSpeed * CAM_SPEED_NOTCH ** notches / CAM_SPEED_STEP) * CAM_SPEED_STEP,
    CAM_SPEED_MIN, CAM_SPEED_MAX);
  settings.camSpeed = v;
  rig.setSpeed(v);
  save();
  const text = `Move speed ${v.toFixed(2)}×`;
  if (speedToast?.isConnected) speedToast.querySelector('.nt-text').textContent = text;
  else speedToast = hud.toast(text);
}
// F: fly to what's under the cursor (Roblox Studio's and Unreal's focus), this many cells short of it
const FOCUS_CELLS = 32;
async function focusCursor() {
  const from = sim, ray = gridRay();
  const hit = await pickRay(ray.origin, ray.direction, true, true);
  if (from !== sim || pov?.active) return;
  if (!hit.valid) { hud.toast('Nothing under the cursor to fly to', { kind: 'error' }); return; }
  rig.focus(cellInScene(hit.cell), FOCUS_CELLS * volume.matrixWorld.getMaxScaleOnAxis());
  pacer.wake();
}
// Alt + left drag orbits the point under the cursor (the hovered cell)
bindCameraMouse(canvasEl, rig, controls, {
  enabled: () => !pov?.active,
  pivot: () => (hover.valid && pointerInside ? cellInScene(hover.cell) : null),
  flySpeed: stepFlySpeed,
});
bindBrushEraseClick(canvasEl, {
  canErase: canEraseClick,
  erase: e => eraseClick(e).catch(err => { console.error('Erase click failed', err); hud.toast('Could not erase here. Try again.'); }),
});
async function eraseClick(e) {
  pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  if (shapeDrag) { advanceShape(true); return; }
  if (builderMode !== 'freehand' && isVoxelBrush(settings.tool)) {
    if (!startShape(builderMode, { secondary: true })) hud.toast('Aim at material to start a cut.');
    return;
  }
  const from = sim, ray = gridRay(), stroke = brushStroke(ERASE_TOOL);
  const hit = await pickRay(ray.origin, ray.direction, true);
  const cell = hit.valid ? hit.cell.clone() : null;
  if (from !== sim || !cell || hit.id < 0 || !canEraseClick()) return;
  if (!mp.isGuest) {
    sim.snapshot(toolById(ERASE_TOOL).name);
    toolbar.setUndoEnabled(true);
  }
  paintStroke({ ...stroke, center: cell.addScalar(0.5) });
  pacer.wake();
}
canvasEl.addEventListener('pointermove', (e) => {
  pointerPickDirty = true;
  pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  pointerClient = [e.clientX, e.clientY];
  pointerInside = true;
  uiHover = false;
});
canvasEl.addEventListener('pointerleave', () => { pointerInside = false; });
canvasEl.addEventListener('pointerdown', (e) => {
  if (pov?.active) {   // POV handles its own mouse buttons, but for the tool gun's middle one:
    // pick up what it aims at, Minecraft creative's pick block (TPT's middle click samples too)
    if (e.button === 1 && pov.locked && pov.toolbelt?.selectedKey === 'TOOLGUN') {
      e.preventDefault();
      if (!pickHovered()) hud.toast('Nothing to pick there. That\'s air.', { kind: 'error' });
    }
    return;
  }
  if (e.pointerType === 'touch') touchDown(e);
  else press(e);
});
function press(e) {
  if (checkpointRestoring()) return;
  if (selectedMode === 'factory' || ctx.industry?.building) {
    if (e.button === 0 && !e.altKey && !ctx.industry?.building) hud.toast('Use Build for machines, or choose 1st to mine.');
    return;
  }
  const wasEditing = !!signs?.editing;
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  if (e.button !== 0 || e.altKey || wasEditing) return; // a click that just finishes editing a sign doesn't paint
  pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  if (eyedropper) {
    if (!pickHovered()) hud.toast('Nothing to pick there. That\'s air.', { kind: 'error' });
    return;
  }
  if (pendingShape) return;
  if (shapeDrag) { advanceShape(); return; }
  const gesture = drawModeOf(e), voxel = isVoxelBrush(settings.tool);
  const fillMode = gesture === 'fill' && fills(settings.tool);
  const rayDrag = (gesture === 'box' || gesture === 'line') && rayKindOfTool(settings.tool) !== RAY_KIND.NONE;
  const mode = gesture === 'box' ? (voxel && builderHollow ? 'hollow' : 'box') : gesture === 'line' ? 'line' : builderMode;
  if (gesture !== 'fill' && mode !== 'freehand' && (voxel || rayDrag)) {
    if (settings.tool === PROP_TOOL && !propValue()) { openProp(); return; }
    const drag = gesture != null;
    if (!startShape(mode, { pointerId: drag ? e.pointerId : null })) hud.toast('Aim at an editable face to start the shape.');
    else if (drag && e.pointerType !== 'touch') canvasEl.setPointerCapture(e.pointerId);
    return;
  }
  if (worldAim()) {
    // a big map: the window comes to the press (workAt); nothing under the cursor (the sky) paints nothing
    if (!hover.valid) return;
    workAt(hover.cell.x + sim.origin.x, hover.cell.z + sim.origin.z);
    // One-click tools and fills wait for the window; freehand starts now.
    const stroke = !fillMode && !isOneClick(settings.tool);
    if (!stroke && !(inWindow(hover.cell) && windowAtRest())) {
      parked = {
        e: { button: 0, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, clientX: e.clientX, clientY: e.clientY, pointerId: e.pointerId, pointerType: e.pointerType, replay: true },
        hover: { cell: hover.cell.clone().add(sim.origin), face: hover.face, id: hover.id, T: hover.T, P: hover.P }, at: performance.now(),
      };
      return;
    }
  }
  if (clickTool() !== null) return;
  // TPT's PropertyTool does nothing until its window holds a value that reads
  if (settings.tool === PROP_TOOL && !propValue()) { hud.toast('Give the Property tool a value first (⌘P)'); openProp(); return; }
  dragAxis = hoverOnSlice() ? cutaway.axis : 1;
  dragCoord = (hover.valid ? hoverBrushCenter(tmpV).getComponent(dragAxis) : isTool() ? 0.5 : settings.radius)
    + sim.origin.getComponent(dragAxis);
  if (fillMode) { fillAt(); return; }
  startStroke(settings.tool);
  if (e.pointerType !== 'touch' && !e.replay) canvasEl.setPointerCapture(e.pointerId);   // (a touch is captured already; a replayed press's button may be up)
}

// The tools whose press is one click (clickTool), not a stroke.
const isOneClick = (t) => t === SIGN_TOOL || t === LIGHTNING_TOOL || isSpawnerTool(t) || isBuild(t);
// A parked press (press: a big map's click or fill past the window) runs once the window holds its spot
// and has come to rest, as if made there now; past WORK_ARRIVAL_MS it's dropped.
function replayParked() {
  if (!parked) return;
  const cell = new THREE.Vector3().copy(parked.hover.cell).sub(sim.origin);
  if (!inWindow(cell) || !windowAtRest()) {
    if (performance.now() - parked.at > WORK_ARRIVAL_MS) { parked = null; hud.toast('The simulation didn\'t get there in time. Try again', { kind: 'error' }); }
    return;
  }
  const p = parked;
  parked = null;
  Object.assign(hover, { valid: true, face: p.hover.face, id: p.hover.id, T: p.hover.T, P: p.hover.P });
  hover.cell.copy(cell);
  press(p.e);
}

// A click with a one-click tool (a sign, lightning, a spawner, a construction)
// at `hover`: under the cursor in the god view, under the crosshair through the
// tool gun. true if it did something, false if it couldn't (it says why),
// null if the tool paints a stroke instead.
function clickTool() {
  if ((settings.tool === SIGN_TOOL || isDecoTool(settings.tool) || isSpawnerTool(settings.tool)) && mp.guardEntities?.()) return false;
  if (selectedMode === 'factory' || ctx.industry?.building) return false;
  if (isDecoTool(settings.tool) && mp.guard()) return false;   // decoration isn't in the host's stream yet (src/deco.js)
  if (settings.tool === SIGN_TOOL) {
    if (signs && hover.valid) { signs.add({ cell: hover.cell.clone(), normal: faceNormal(hover.face) }); return true; }
    if (!signs) hud.toast(wire('signs') ? 'Signs are still loading' : notYet('Signs'));
    return false;
  }
  if (settings.tool === LIGHTNING_TOOL) {
    if (mp.guard()) return false;
    if (!lightning) { hud.toast(notYet('Lightning'), { kind: 'error' }); return false; }
    if (!hover.valid) { hud.toast('Click a surface to strike it', { kind: 'error' }); return false; }
    sim.snapshot(toolById(LIGHTNING_TOOL).name);
    toolbar.setUndoEnabled(true);
    lightning.strikeTool(sim, hover, settings.radius);
    pacer.wake();
    return true;
  }
  if (isSpawnerTool(settings.tool)) {
    if (mp.guard()) return false;
    if (!spawners) { hud.toast(notYet('Spawners'), { kind: 'error' }); return false; }
    if (!hover.valid) { hud.toast('Click a surface to set it on', { kind: 'error' }); return false; }
    const kind = SPAWNER_KIND[settings.tool];
    const r = spawners.place(kind, feetOnHit(hover));
    pacer.wake();
    if (r === 'full') hud.toast('That many is the limit', { kind: 'error' });   // GMod's LimitHit
    else hud.toast(r === 'removed' ? 'Player spawn removed' : SPAWNER_SET[kind] ?? `${toolById(settings.tool).name} spawned`);
    return r !== 'full';
  }
  if (isBuild(settings.tool)) {
    if (mp.guard()) return false;
    if (!builds) { hud.toast(wire('mesh') ? 'Constructions are still loading' : notYet('Constructions')); return false; }
    if (!builds.ready) return false;
    sim.snapshot(toolById(settings.tool)?.name);
    toolbar.setUndoEnabled(true);
    lastShrine = 0;
    builds.place();
    // a shrine's orbs go with its snapshot: undoing it takes them away (undo)
    if (lastShrine) { sim.history.at(-1).note = { shrine: lastShrine }; hud.toast('Shrine set: in first person (V), take one perk and the others vanish', { kind: 'hint' }); }
    return true;
  }
  return null;
}

// A brush stroke of `tool` from now until the button lets go (undone as one).
function startStroke(tool) {
  if (selectedMode === 'factory' || ctx.industry?.building) return;
  if (!mp.isGuest) {
    sim.snapshot(toolById(tool)?.name);
    toolbar.setUndoEnabled(true);
  }
  strokeTool = tool;
  painting = true;
  strokePainted = releasePending = false;
  heldCenter = null;
  windFromValid = false;
  pacer.wake();
}

// The tool gun (pov/tools/toolgun.tool.js, Garry's Mod's gmod_tool): the god
// view's click at the crosshair, with whatever the spawn menu picked last. In
// first person the pick follows the crosshair (requestPick), so `hover` is
// what the gun points at.
const ERASE_TOOL = TOOLS.find((t) => t.key === 'ERASE').id;   // its right button: TPT's right mouse paints its secondary element, nothing by default
const GUN_AIR_DIST = HAND_REACH;   // cells: a stroke started at the sky pours a hand's reach (Minecraft's) in front of you
const toolGun = {
  get item() { return toolById(settings.tool); },
  // it's in hand this frame: the brush and the construction ghost follow the crosshair (updateGunBrush)
  aim(canBuild) { toolGunOut = true; toolGunBuilding = canBuild; },
  get builder() { return isVoxelBrush(settings.tool) ? shapeReadout() : null; },
  cancel() { if (shapeDrag?.pov) shapeDrag = null; },
  // a button went down: 'stroke' while a stroke runs until release(), 'click' for one-click tools, null if nothing happened
  press({ erase = false } = {}) {
    if (checkpointRestoring() || selectedMode === 'factory' || ctx.industry?.building || pendingShape) return null;
    if (signs?.editing) { document.activeElement?.blur?.(); return null; }   // as in the god view, the click that ends a sign's edit does nothing else
    if (!erase) {
      const done = clickTool();
      if (done !== null) {
        // a sign takes typing: free the mouse for it (V or a click on the world takes it back)
        if (done && settings.tool === SIGN_TOOL && document.pointerLockElement) document.exitPointerLock();
        return done ? 'click' : null;
      }
    }
    if (shapeDrag) { advanceShape(erase); return 'click'; }
    const tool = erase ? ERASE_TOOL : settings.tool;
    if (builderMode !== 'freehand' && isVoxelBrush(settings.tool)) {
      if (tool === PROP_TOOL && !propValue()) { hud.toast('Give the Property tool a value first in god view.'); return null; }
      if (startShape(builderMode, { secondary: erase })) return 'click';
      hud.toast(erase ? 'Aim at material to start a cut.' : 'Aim at an editable face to start the shape.');
      return null;
    }
    if (tool >= 0) {
      if (!aimScreenRay()) return null;
      strokeDist = hover.valid ? presentationPoint(hoverBrushCenter(tmpV, tool), tmpV).distanceTo(povRay.origin) : GUN_AIR_DIST;
    }
    startStroke(tool);
    return 'stroke';
  },
  release() { painting = false; },
};
addEventListener('pointerup', (e) => {
  if (e.button !== 0) return;
  // a click shorter than the GPU's frame (its frames still in flight, B3)
  // has painted nothing yet: it paints once, on the next tick that runs
  if (painting && !strokePainted) {
    releasePending = true;
    // a big map's click past the window: its one paint waits for the window, where it was clicked
    if (worldAim() && brushValid && !inWindow(brushCenter)) { heldCenter = brushCenter.clone().add(sim.origin); heldAt = performance.now(); }
  } else painting = false;
  if (shapeDrag?.pointerId === e.pointerId) {
    pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    advanceShape();
  }
});
canvasEl.addEventListener('pointercancel', (e) => {
  if (shapeDrag?.pointerId === e.pointerId) shapeDrag = null;
});

// Touch: one finger paints, two fingers turn and zoom (controls.touches). A finger
// that lands has no hover pick yet, so it picks where it touched first; and it waits
// TOUCH_PRESS_DELAY_MS, so a second finger starting a turn cancels it before it pours.
const TOUCH_PRESS_DELAY_MS = 90;
const TOUCH_TAP_MS = 120;   // a tap that lifted before the press started still pours this long
const touchesDown = new Set();
let touchPress = 0;          // the pending press's id (0: none)
function touchDown(e) {
  touchesDown.add(e.pointerId);
  if (touchesDown.size > 1) { touchPress = 0; painting = false; return; }
  pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  pointerClient = [e.clientX, e.clientY];
  pointerInside = true;
  uiHover = false;
  const id = ++touchPress, ray = gridRay();
  Promise.all([pickRay(ray.origin, ray.direction, true, true), new Promise((r) => setTimeout(r, TOUCH_PRESS_DELAY_MS))]).then(([hit]) => {
    if (touchPress !== id) return;
    touchPress = 0;
    Object.assign(hover, { valid: hit.valid, face: hit.face, id: hit.id, T: hit.T, P: hit.P });
    hover.cell.copy(hit.cell);
    press(e);
    if (painting && !touchesDown.size) setTimeout(() => { if (!touchesDown.size) painting = false; }, TOUCH_TAP_MS);
  }).catch(() => { if (touchPress === id) touchPress = 0; });
}
const touchUp = (e) => {
  if (e.pointerType !== 'touch') return;
  touchesDown.delete(e.pointerId);
  if (e.type === 'pointercancel') { touchPress = 0; painting = false; }
};
addEventListener('pointerup', touchUp);
addEventListener('pointercancel', touchUp);
canvasEl.addEventListener('contextmenu', (e) => e.preventDefault());

// Shift + scroll changes the brush size instead of zooming.
canvasEl.addEventListener('wheel', (e) => {
  if (!e.shiftKey || pov?.active) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const d = e.deltaY || e.deltaX;
  if (d) setRadius(settings.radius + (d > 0 ? -1 : 1));
}, { capture: true, passive: false });

function setRadius(r) {
  settings.radius = THREE.MathUtils.clamp(Math.round(r), 1, 24);
  dock.sync();
  save();
  pacer.wake();
}

let stepOnce = false;
let timeShown = NaN;   // the time of day the drawer last showed
let wantShot = false;
// Calls waiting for the next presented frame (a save's thumbnail: src/wire/saves.js),
// run in that frame's task once it is submitted, so the canvas still holds it.
const frameWaiters = [];
function onNextFrame(fn) { frameWaiters.push(fn); pacer.wake(); }
const wantFrame = () => wantShot || frameWaiters.length > 0;

addEventListener('keydown', (e) => {
  if (pov?.editingWand || isTyping() || checkpointRestoring()) return;
  if ((shapeDrag || pendingShape) && is(e, KEYS.escape)) {
    e.preventDefault();
    shapeDrag = pendingShape = null;
    pacer.wake();
    return;
  }
  if (is(e, KEYS.slice)) { e.preventDefault(); if (!e.repeat) actions.slice(); return; }
  if (is(e, KEYS.sliceFlip)) { e.preventDefault(); if (!e.repeat) actions.sliceFlip(); return; }
  if (is(e, KEYS.sliceBack) || is(e, KEYS.sliceForward)) {
    e.preventDefault(); actions.sliceDepth(cutaway.coord + (is(e, KEYS.sliceBack) ? -1 : 1) * (e.shiftKey ? 8 : 1)); return;
  }
  if (is(e, KEYS.checkpointSave)) { e.preventDefault(); if (!e.repeat) actions.saveCheckpoint(); return; }
  if (is(e, KEYS.checkpointReset)) { e.preventDefault(); if (!e.repeat) actions.resetCheckpoint(); return; }
  const mod = e.metaKey || e.ctrlKey;
  if (is(e, KEYS.undo)) { e.preventDefault(); undo(); return; }
  // ⌘S saves, ⌘O opens the Saves list: every program's keys (TPT has none: its Save
  // and Open buttons go local with Ctrl held, GameView.cpp saveSimulationButton, searchButton)
  // (in the body Ctrl is the camera key and S walks back: there only ⌘ saves; Settings' Save always does)
  const fileMod = e.metaKey || !pov?.active;
  if (fileMod && is(e, KEYS.save)) { e.preventDefault(); if (!e.repeat) actions.saveGame(); return; }
  if (fileMod && is(e, KEYS.openSaves)) { e.preventDefault(); if (!e.repeat) actions.openSaves(); return; }
  if (!pov?.active && is(e, KEYS.deco)) { e.preventDefault(); toggleDeco(); return; }   // (in the body, Ctrl swims)
  // TPT's Ctrl+; (specific delete) and Ctrl+P (the Property tool): GameView.cpp OnKeyPress
  if (mod && is(e, KEYS.specificDelete) && !pov?.active) { e.preventDefault(); toggleEditMode('specificDelete'); return; }
  if (is(e, KEYS.property) && !e.shiftKey) { e.preventDefault(); if (!pov?.active) openProp(); return; }
  if (mod) return;
  // the body's own key for these: F is the kick there
  if (is(e, KEYS.firstPerson)) { if (!e.repeat) actions.firstPerson(); return; }
  if (is(e, KEYS.focus) && !pov?.active) {
    if (!e.repeat) focusCursor().catch((err) => console.error('Focus failed', err));
    return;
  }
  // Intentional (lead decision, 2026-10-24): T is chat when playing together; the spawn menu's button toggles it then
  if (is(e, KEYS.chat) && mp.chatAvailable) { e.preventDefault(); mp.openChat(); return; }   // POV included
  // Builder keys are shared with god view while the Tool Gun is in hand;
  // the rest of POV's keys still belong to the body (H drinks, B edits wands).
  const gunKeys = !!pov?.active && pov.locked && pov.toolbelt?.selectedKey === 'TOOLGUN';
  if (!pov?.active || gunKeys) {
    if (is(e, KEYS.builderMode)) {
      e.preventDefault();
      if (!e.repeat) {
        builderMode = nextBuilderMode(builderMode);
        if (builderMode === 'box' || builderMode === 'hollow') builderHollow = builderMode === 'hollow';
        shapeDrag = parked = null;
        hud.toast(`Build mode: ${BUILDER_NAME[builderMode]}`);
        pacer.wake();
      }
      return;
    }
    if (is(e, KEYS.builderHollow)) {
      e.preventDefault();
      if (!e.repeat) {
        builderHollow = !builderHollow;
        if (builderMode === 'box' || builderMode === 'hollow') builderMode = builderHollow ? 'hollow' : 'box';
        const d = shapeDrag?.draft;
        if (d?.kind === 'box' && !d.carve && isVoxelBrush(shapeDrag.tool)) d.hollow = builderHollow;
        hud.toast(builderHollow ? 'Hollow boxes on' : 'Hollow boxes off');
        pacer.wake();
      }
      return;
    }
    if (is(e, KEYS.brushSmaller)) { setRadius(settings.radius - 1); return; }
    if (is(e, KEYS.brushBigger)) { setRadius(settings.radius + 1); return; }
  }
  if (pov?.blocksKey(e)) return;   // POV owns movement, Space and the digits while active
  // (flying up and down: camera.js)
  if (is(e, KEYS.step)) { stepOnce = true; pacer.wake(); }
  else if (is(e, KEYS.brushShape)) { settings.shape ^= 1; dock.sync(); save(); }
  else if (is(e, KEYS.replaceMode)) toggleEditMode('replace');
  else if (is(e, KEYS.specificDelete)) toggleEditMode('specificDelete');
  else if (is(e, KEYS.target)) targetHovered();
  else if (is(e, KEYS.airMode)) setSimMode('airMode', nextMode('airMode', settings.airMode), true);
  else if (is(e, KEYS.ambientHeat)) setSimMode('ambientHeat', nextMode('ambientHeat', settings.ambientHeat), true);
  else if (is(e, KEYS.eyedropper)) { if (!(pointerInside && !uiHover && pickHovered())) setEyedropper(!eyedropper); }
  else if (is(e, KEYS.resetCamera)) actions.resetCamera();
  else if (is(e, KEYS.spawnMenu)) dock.toggle();
  else if (is(e, KEYS.find)) { e.preventDefault(); dock.focusSearch(); }
  else if (is(e, KEYS.settings)) actions.toggleSettings();
  else if (is(e, KEYS.help)) actions.toggleHelp();
  // holding the screenshot key must not download a stream of images
  else if (is(e, KEYS.screenshot)) { e.preventDefault(); if (!e.repeat) actions.screenshot(); }
  else if (is(e, KEYS.escape)) {
    const overlay = eyedropper || shaderPanel.isOpen || settingsPanel.isOpen || help.isOpen || mp.panelOpen;
    setEyedropper(false); setShadersOpen(false); setSettingsOpen(false); help.setOpen(false); mp.closePanel();
    // nothing open: out of a construction's options, else pause or resume, every game's Esc
    // (Intentional (user request, 2026-11-01): Esc pauses, not Space; the map menu is the toolbar's button).
    // Intentional (gamemode: every one but Sandbox): Esc is the menu, as in every match (game/hud.js says so)
    if (!overlay) {
      if (isBuild(settings.tool)) leaveBuild();
      else if (selectedMode !== 'sandbox') actions.openMenu();
      else setPaused(!settings.paused);
    }
  }
  else if (/^[0-9]$/.test(e.key)) { const v = VIEWS.find((x) => x.hotkey === e.key); if (v && !e.repeat) setView(v.id); }
});
addEventListener('blur', () => {
  painting = false;
  shapeDrag = null;
});
// (no frame is open here: each tick submits its own before it returns, so the
// canvas texture it drew into is never resized under a pending submit)
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ---------------------------------------------------------------- profiler (Settings → Developer)
// gfx/profiler.js measures (gpu.timing in split mode) and ui/profiler.js shows.
const profPanel = createProfilerPanel({ onClose: () => { settings.profiler = storedProfiler = false; save(); applyProfiler(); },
  onCost: () => prof.cost?.show(),
  fullReport: () => (prof.landed.length ? prof.report().text : null) });
const prof = createProfiler(gpu, {
  // (renderScale: the scene's share of the canvas's pixels, post's present share included: Fast on Retina works at ½)
  describe: () => ({ sim, renderScale: post.renderScale * (post.settings.present ?? 1), canvas: [canvas.width, canvas.height], pixelRatio, bytes: post.threeBytes,
    // (the HUD's old line) steps/s as the simulation runs them, preview's draw rate apart; a big map's
    // whole world beside its window; auto resolution's share of the screen's pixels across, as the presets
    stepsPerSec: settings.paused || mp.isGuest ? 0 : stepRate, world: mapKind.streamed ? win.size : null,
    screenShare: autoRes.enabled ? post.renderScale * pixelRatio / DEVICE_RATIO : null }),
  onSample: profPanel.update,
  onFrame: profPanel.frame,
  // prof.enable() from the console or a tool sticks: it is the setting (the frame loop applies the setting
  // each tick, and used to switch a direct enable(true) straight back off before a frame was timed)
  onChange: (on) => {
    settings.profiler = on;
    profPanel.show(on);
    post.onPass = on ? postPass : null;
  },
  // what the report says was measured (gfx/profileReport.js): two reports compare only on equal setups
  context: () => ({
    ...currentMap(),
    view: VIEWS.find((v) => v.id === renderView)?.key ?? String(renderView),
    detail: detailKey(frameDetail) || 'none',
    taa: !!post.settings.taa, upscale: post.settings.upscale, adaptive: !!post.settings.adaptive,
    resolutionScale: post.settings.resolutionScale, autoRes: !!autoRes.enabled,
    autoResSteering: autoRes.enabled ? autoRes.steering : null, autoResChanges: autoRes.enabled ? autoRes.changes : null,
    pose: { eye: camera.position.toArray(), target: controls.target.toArray(), fov: camera.fov, pov: !!pov?.active },
    testMode: testMode ?? null, paused: !!settings.paused, pov: !!pov?.active,
    // the physics governor: game speed, its stages' GPU costs (v2/host.js)
    physics: { ticksPerSec: settings.paused || mp.isGuest ? 0 : stepRate / LEGACY_STEPS_PER_TICK, hz: HOST_HZ, stages: physicsGovernor.costs,
      budgetMs: physicsGovernor.budget, drawMs: physicsGovernor.drawMs, inFlight: !!physicsV2?.tickInFlight },
    sceneTarget: post.inSize ? [...post.inSize] : null,
  }),
  buildReport: (input) => { const r = buildProfileReport(input); r.text = formatProfileReport(r); return r; },
});
// post's passes after the scene (the view's raymarch) are a phase of their own
const postPass = (name) => { if (name === 'scene') prof.phase('post'); };
function applyProfiler() { prof.enable(settings.profiler); }   // (onChange shows the panel and hooks post)

// ---------------------------------------------------------------- loop
const clock = new THREE.Timer();
clock.connect(document);   // hidden-tab time is not rendering cost
let animTime = 0;   // s the simulation has run: the scene's own animations (perk orbs, arena banners)
// The fps readout: the frames the canvas presented (gpu/present.js counts them, on big maps and small,
// post-only frames too) over the time spent presenting them. Render on demand draws nothing once the
// view has settled, and deep idle stops the loop: that time is not frame time (counted, it would read
// as a low rate), so the readout keeps its last rate meanwhile; it used to read "idle". A slow frame is
// frame time however long it takes: frames 330 ms apart read 3 fps (a gap over FPS_WINDOW used to
// restart the count).
let fps = null, fpsFrames = 0, fpsTime = 0, presentedSeen = 0, loopSlept = false;
let stepTime = 0, stepCount = 0, stepRate = 0;
let shownDt = 0;   // s of ticks since the last presented frame (the slow-view record's interval)
// Render on demand (gfx/pacing.js). The derived passes settle once the slowest
// field EMA and the GI blend (each probe is traced every other frame) have
// converged; the view once TAA's history has (upscaled, it accumulates for
// longer), or at once without TAA (tools turn it off: no history to converge).
const GI_PROBE_EVERY = 2;
const pacer = createPacer({
  derivedSettle: () => Math.max(...[...CHANNELS, ...MEDIA].map((c) => settleFrames(c.ema)), settleFrames(GI_BLEND, GI_PROBE_EVERY)),
  viewSettle: () => (post.settings.taa ? settleFrames(post.settleWeight) : 1),
  presentHz: testMode === 'preview' ? PREVIEW_HZ : MAX_FPS,
  onWake: wakeLoop,
});
// the view's key: a counter that changes when what the view shows does
// (gfx/pacing.js); viewKey.still, when what our own passes draw with does
const viewKey = createViewKey({ still: [volume, floorGrid] });
const viewSettings = createViewSettings(settings);
  bindViewInputWake(window, () => { autoRes.wake(); wakeLoop(); });
let lastVersion = -1, renderedLast = false;
// the browser capping the page at 30 Hz (gfx/pacing.js createCapCheck): say so once
const capCheck = createCapCheck();
let lastIdle = false;
const CAP_NOTICE = 'Your browser is holding this page at 30 fps. In Chrome, turn off Energy Saver (Settings → Performance); on a Mac, Low Power Mode does the same.';
const CAP_NOTICE_MS = 9000;
const DT_MAX = 0.1;      // s: longer gaps (a hidden tab, a sleeping loop) count as this, so animations don't jump
const FPS_WINDOW = 0.5;  // s over which the fps readout averages
// The HUD's fps and the profiler's steps/s, once a counted tick. resting: a presentable tick that drew
// nothing (the view settled); frameDt: s since the last counted tick, a hidden tab's time left out
// (clock.connect). Draw and step rates are separate.
function countHudRates(resting, frameDt, dt, legacyStepped, cpuMs) {
  const presented = presenter.frames - presentedSeen;
  presentedSeen = presenter.frames;
  // The slow-view record's frame interval (gfx/slowViews.js): between presented frames, as the player sees
  // them; a sleep or a settled view starts it over. (A test page's rates are its harness's: parked loops
  // and preview caps are not slow views.)
  if (!testMode) {
    if (loopSlept || (!presented && resting)) { shownDt = 0; slowViews.frame(0); }
    else if (presented) { slowViews.frame(1000 * (shownDt + frameDt) / presented, cpuMs, clock.getElapsed()); shownDt = 0; }
    else shownDt += frameDt;
  }
  // (the first tick after the loop slept: its frameDt is the sleep)
  if (!loopSlept && (presented || !resting)) { fpsFrames += presented; fpsTime += frameDt; }
  loopSlept = false;
  if (fpsTime > FPS_WINDOW && fpsFrames) { fps = fpsFrames / fpsTime; fpsFrames = 0; fpsTime = 0; }
  stepTime += dt;
  stepCount += legacyStepped;
  if (stepTime > FPS_WINDOW) { stepRate = stepCount / stepTime; stepTime = stepCount = 0; }
}
const invVol = new THREE.Matrix4();
const physicsGovernor = createPhysicsGovernor(gpu);   // physics' share of the GPU a frame (v2/host.js)
const autoRes = createAutoResolution();
autoRes.enabled = !testMode || testMode === 'visual'; // intentional preview caps are not GPU slowness
// It steers on each drawn frame's GPU busy time (gfx/autoResolution.js): timestamps stay on while it
// adapts (gpu.timing.background, set each tick), and every frame whose times land feeds it. The physics
// governor reads drawing's cost from the same frames, and gives way to it (v2/host.js).
gpu.timing.addFrameListener((f) => {
  const ms = f.coverage?.busyMs;
  if (ms != null) autoRes.gpu(f.frame, ms, clock.getElapsed());
  physicsGovernor.landed(f);
  slowViews.landed(f);
});
// The slow-view record (gfx/slowViews.js): when the frame rate falls, what the frames cost and where the
// player looked, kept across reloads (__app.slowViews). A picture's state:
const slowEye = new THREE.Vector3(), slowDir = new THREE.Vector3(), slowInv = new THREE.Matrix4();
const slowViews = createSlowViewLog({ state: () => {
  slowEye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(slowInv.copy(volume.matrixWorld).invert());   // (the volume's cells)
  camera.getWorldDirection(slowDir);
  const plates = [...document.querySelectorAll('.tpt-sign')];   // (signs.js: the label plates, hidden ones included)
  const mesh = worldView?.mesh;
  return {
    build: loadBuild, map: settings.preset, scene: settings.scene, size: settings.size, pov: !!pov?.active,
    eye: slowEye.toArray().map((v) => Math.round(v * 10) / 10), dir: slowDir.toArray().map((v) => Math.round(v * 1000) / 1000),
    renderSize: post.inSize ? [...post.inSize] : null, autoScale: autoRes.scale, upscale: settings.upscale,
    physics: { budgetMs: physicsGovernor.budget, drawMs: physicsGovernor.drawMs, stages: physicsGovernor.costs,
      ticksPerSec: stepRate / LEGACY_STEPS_PER_TICK },
    mesh: mesh ? { drawnChunks: mesh.stats.drawnChunks, resident: mesh.resident, dirty: mesh.dirtyCount } : null,
    plates: { shown: plates.filter((e) => e.style.display !== 'none').length,
      hidden: plates.filter((e) => e.classList.contains('is-occluded')).length,
      crowded: !!document.querySelector('.tpt-signs.is-crowded') },
  };
} });
post.onRead = wakeLoop;   // an eye-adaptation reading landed: the view may have more adapting to do

// Screenshots: the canvas, read in the task that submitted its frame (the
// drawing buffer is still the frame's then), and a small credit so shared
// images lead back to the app. The canvas is opaque: its sky is drawn in
// post's composite (docs/webgpu.md F7).
const SHOT_CREDIT = 'tpt3d.codyh.xyz';
const SHOT_CREDIT_SIZE = 0.022;   // credit text height, as a share of the image height
const SHOT_CREDIT_MIN_PX = 12;
const SHOT_CREDIT_ALPHA = 0.75;
const SHOT_MARK_SCALE = 1.5;      // logo mark size relative to the text
const shotMark = Object.assign(new Image(), { src: '/favicon.svg' });

function saveScreenshot() {
  const src = canvas, w = src.width, h = src.height;
  const shot = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx2d = shot.getContext('2d');
  ctx2d.drawImage(src, 0, 0);   // same task as the frame's submit, so the drawing buffer is still intact

  const px = Math.max(SHOT_CREDIT_MIN_PX, Math.round(h * SHOT_CREDIT_SIZE)), mark = px * SHOT_MARK_SCALE;
  ctx2d.font = `600 ${px}px Archivo, sans-serif`;
  ctx2d.textBaseline = 'middle';
  ctx2d.globalAlpha = SHOT_CREDIT_ALPHA;
  ctx2d.shadowColor = 'rgba(0, 0, 0, 0.6)';
  ctx2d.shadowBlur = px / 2;
  ctx2d.fillStyle = '#e7eaf0';
  const tw = ctx2d.measureText(SHOT_CREDIT).width, y = h - px - mark / 2;
  ctx2d.fillText(SHOT_CREDIT, w - px - tw, y);
  if (shotMark.complete && shotMark.naturalWidth) ctx2d.drawImage(shotMark, w - px - tw - px / 2 - mark, y - mark / 2, mark, mark);

  shot.toBlob((blob) => {
    if (!blob) return;
    const a = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(blob),
      download: `powder-toy-3d-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    hud.toast('Screenshot saved', { icon: 'camera' });
  });
}


// ---------------------------------------------------------------- a presented frame
// The sprint blur's strength this frame (gfx/sprintBlur.js), eased from the last.
function sprintBlurNow(dt) {
  const allowed = settings.sprintBlur && !REDUCED_MOTION.matches && pov?.mode === 'on'
    && !pov.player?.dead && !pov.vehicles.seated && pov.camera.zoom === 1;
  return allowed ? sprintBlurStep(post.settings.sprintBlur, pov.player?.sprintRush ?? 0, dt) : 0;
}
// FrameUniforms for a frame of `cam` in view `view` (gfx/uniforms.js): written
// once per frame, in post's prepare hook, from the jittered camera.
function frameValues(cam, view, jitter) {
  return {
    camera: cam, model: volume.matrixWorld, sun: SUN, view, shadowRes: vol.shadowRes, time: viewTime, lightGain: GLOW_GAIN,
    shadows: true, sea: win?.P?.sea ?? 0, jitter,
    cutaway: localCutaway(),
    sourceStyle: selectedMode === 'crueltySquad' && isMaterialView(view),
  };
}
let frameDerived = false;   // this frame runs the derived passes (pacer.derived)
let frameDetail = {};       // the material view's ready detail this frame
let renderView = settings.view;   // settings.view is the request; this is the complete presented view
const readyVolumeView = createReadyVolumeView();
const camGrid = new THREE.Vector3();   // the eye in grid cells (the volume's uCam)
// wakes the frame loop once a pipeline the frame wanted is built
const waited = new WeakSet();
function wakeWhen(promise) {
  if (waited.has(promise)) return;
  waited.add(promise);
  promise.then(() => pacer.wake(), () => {});
}
// The wires' per-frame hooks (src/wire/frameWires.js), run through these dispatchers, never by hand.
const frameWires = createFrameWires(live, () => ctx);

// three.js's meshes of one kind into the scene target, seen by `cam`: the
// opaque ones before our scene pass (clearing it; Sync log S1: the volume
// marches to their depth), the transparent ones after it. False when there are none.
// clear false: the opaque ones over what the target holds, depth-tested
// against it (a mesh-only frame's kept scene, gfx/meshFrames.js).
function collectThreeMeshes(cam) {
  const kinds = { opaque: false, transparent: false };
  scene.traverseVisible((o) => {
    if (!(o.isMesh || o.isLine || o.isPoints || o.isSprite) || !o.layers.test(cam.layers)
      || (o.isInstancedMesh && o.count === 0)) return;
    const collect = (m) => {
      if (!m?.visible) return;
      if (m.transparent || m.transmission > 0 || m.transmissionNode?.isNode || m.backdropNode?.isNode) kinds.transparent = true;
      else kinds.opaque = true;
    };
    if (Array.isArray(o.material)) o.material.forEach(collect);
    else collect(o.material);
  });
  return kinds;
}
function threeMeshes(p, transparent, cam = camera, clear = !transparent, kinds = collectThreeMeshes(cam)) {
  if (!(transparent ? kinds.transparent : kinds.opaque)) return false;
  const { opaque, transparent: trans } = renderer;
  // Three already splits its render list by material; scene visibility (and
  // in particular the children of a mesh from the other pass) stays untouched.
  renderer.opaque = !transparent;
  renderer.transparent = transparent;
  try {
    renderer.setRenderTarget(p.sceneTarget.rt);
    if (clear) { renderer.setClearColor(0x000000, 0); renderer.autoClear = true; }
    presentation.prepare(scene, cam);   // (the jittered projection: the bend's clip ↔ world for this render)
    renderer.render(scene, cam);
  } finally {
    renderer.autoClear = false;
    renderer.setRenderTarget(null);
    renderer.opaque = opaque;
    renderer.transparent = trans;
  }
  return true;
}

// The scene pass (F1): the floor grid, the wires below the volume (a world's
// far field), the volume, the wires above it, the box's edges, the brush.
// Lines are one rendered pixel wide: under TAAU that is 1/scale output pixels,
// so the grid and the box outline fade by the render scale to keep their weight.
let volumeDrawn = false;   // the last presented frame drew the volume (__app.view.volumeDrawn)
let volumeFormat;
// Select once, before any presentation consumer writes uniforms or draws.
// The far meshes discard live-window columns even without a local draw; a
// pending shader must therefore keep the actual previous full-resolution view.
function selectRenderView() {
  const format = vol.format;
  if (volumeFormat !== format) { post.reset(); meshFrames.drop(); sim.resetGI(); volumeFormat = format; }
  let next = { view: viewKeyOf(settings.view), detail: frameDetail, curved: !!warpNow()?.k, format };
  if (blocks) {
    readyVolumeView.reset();
  } else {
    if (next.curved && isMaterialView(next.view)
      && vol.pipeline(next.view, next.detail, 'idle', true).state !== 'ready') next.detail = baseDetail();
    const pipe = worldView?.draws(next.view, next.curved) ? worldView.pipeline(next.view, next.detail, 'now')
      : vol.pipeline(next.view, next.detail, 'now', next.curved);
    const required = [pipe];
    if (pipe.state !== 'ready') { coldShader.watch(pipe); wakeWhen(pipe.ready); }
    if (windowShadows(next.view, next.curved)) {
      if (vol.shadowState !== 'ready') wakeWhen(vol.shadowReady());
      required.push({ state: vol.shadowState });
    }
    next = readyVolumeView.select(vol, next, required);
  }
  const id = VIEWS.find((v) => v.key === next.view).id;
  if (renderView !== id) { post.reset(); meshFrames.drop(); sim.resetGI(); }
  renderView = id;
  frameDetail = next.detail;
}
// The volume's draw into rp (the scene pass), its
// options this frame's (cut.take(): the meshes' depth, once a frame).
// Returns whether it drew.
function drawVolume(rp, p) {
  const view = viewKeyOf(renderView), detail = frameDetail;
  const meshDepth = prepassed ? null : cut.take();   // (the split march took it before the scene pass)
  prepassed = false;
  const warp = warpNow(), curved = !!warp && warp.k !== 0;
  // The material views march the world in world cells (gfx/worldView.js), on every map.
  // Same look (data views, Plain and the rolling log, docs/seamless-world.md): heat, pressure,
  // flow and X-ray, Plain (gfx/blocks.js) and the rolling log's curved variant keep the box's
  // march of physics' window for now.
  const world = !testBoxMarch && worldView?.draws(view, curved);
  const drew = !testNoVolume && (world
    ? worldView.draw(rp, { view, detail, meshDepth, inSize: p.inSize, marchNear: pov?.marchNear ?? 0, aerCopy: 0, floorLines: mapKind.boxFrame, boxed: frameBoxed, cut: frameCut })
    : vol.draw(rp, { view, detail, meshDepth, inSize: p.inSize, marchNear: pov?.marchNear ?? 0, aerCopy: 0, warp }));
  if (!drew && !testNoVolume) {
    // (its pipeline is building: the frame goes without it, and the toast says why after a moment)
    const pipe = world ? worldView.pipeline(view, detail, 'now') : vol.pipeline(view, detail, 'now', curved);
    coldShader.watch(pipe);
    wakeWhen(pipe.ready);
  }
  return drew;
}
// The split world march's stages, recorded before the scene pass as passes of their own (gfx/worldView.js
// prepass; its draw in the scene pass composites them): for the frame's view (renderView) or a still's.
let prepassed = false;
function worldPrepass(p, view = viewKeyOf(renderView), detail = frameDetail, warp = warpNow(), opaqueDrew = false) {
  prepassed = false;
  if (testNoVolume || !worldMarchFrame(view, !!warp?.k) || (!worldView.fastRaster && !worldView.splits(detail))) return;
  const meshDepth = cut.take();
  prepassed = true;
  worldView.prepass(gpu.frame, { view, detail, meshDepth, marchNear: pov?.marchNear ?? 0, aerCopy: 0, floorLines: mapKind.boxFrame, boxed: frameBoxed, cut: frameCut, target: p.sceneTarget.color,
    opaqueSource: p.sceneTarget, loadOpaque: Boolean(opaqueDrew), edgeSea: worldView.fastRaster ? rasterSeaParams() : null, inSize: p.inSize, allocSize: p.allocSize });
}
// Whether the world march draws `view` this frame (else the box volume or the blocks do).
function worldMarchFrame(view, curved) { return !blocks && !testBoxMarch && !!worldView?.draws(view, curved); }
function fastRasterFrame(view = viewKeyOf(renderView), curved = !!warpNow()?.k) {
  return worldMarchFrame(view, curved) && worldView.fastRaster;
}
function usesFarField(view = viewKeyOf(renderView), curved = !!warpNow()?.k) {
  return mapKind.streamed && isMaterialView(view) && !fastRasterFrame(view, curved);
}
// A big map's full detail is live's: physics' window's box (shaders/world/reach.js). The world march draws
// inside it and the far view (world/far.js) outside it, once the far view draws (its pipeline ready, the
// far field built); until then the march draws the whole world, so there is no hole. Latched per frame
// (prepare) so the march and the far view agree. Intentional (small maps): no far view, the march draws
// the whole world, as live's box.
let frameBoxed = false;
// the box it draws at full detail, latched with it: about physics' window's size round the focus (world/window.js
// cutBox, unsnapped: the far view fades in across its band, shaders/world/reach.js CUT_BAND)
let frameCut = null;
function marchBoxed(view, curved) {
  // The exact world copy draws both the window and its distance in a slice.
  // Do not composite a coarse far-field hit in front of that exposed face.
  return !cutaway.enabled && !truthView && usesFarField(view, curved) && worldMarchFrame(view, curved) && !!win?.far?.drawable;
}
// A big map's far view (world/far.js drawPass): its own pass, 'far view', after three's opaque meshes and
// the world march's stages, before the scene pass, into the scene target with its depth (drew: the meshes
// are in it, loaded). It draws the sky and the open sea too, so the scene pass's sky is left out (farDrawn:
// drawSkyFor). It draws past physics' window's box, as live: on the world march's frames only once the
// march keeps to the box (frameBoxed). Returns whether the scene pass loads.
let farDrawn = false;
function farPass(p, drew, view = viewKeyOf(renderView), curved = !!warpNow()?.k) {
  farDrawn = false;
  const far = win?.far;
  if (!far || !usesFarField(view, curved) || (worldMarchFrame(view, curved) && !frameBoxed)) return drew;
  farDrawn = far.drawPass(gpu.frame, { color: p.sceneTarget.color, depth: p.sceneTarget.depth, inSize: p.inSize, load: drew, march: frameBoxed, winLo: win?.drawOrigin ?? null, cut: frameCut });
  return drew || farDrawn;
}
let testNoVolume = false;  // test.renderOnce({ volume: false }): a frame without it, the smoke test's reference
let testBoxMarch = false;  // test.renderOnce({ boxMarch: true }): the box's march in place of the world's (A/B shots)
// The sea past a World's edge where its water reaches it (gfx/edgeSea.js), for
// the sky pass, in the window's grid cells; the edge's mask is found once a world.
const edgeSeas = new WeakMap();
function worldEdgeSea() {
  if (!win?.P || !sim) return null;
  if (!edgeSeas.has(win.P)) edgeSeas.set(win.P, sceneEdgeSea(win.scene, win.P));
  return edgeSeas.get(win.P);
}
function worldSea() {
  const sea = worldEdgeSea();
  return sea ? edgeSeaParams(sea, win.P.size, sim.origin) : null;
}
// The mesh sky works in world cells, unlike the window's sky pass.
function rasterSeaParams() {
  const sea = mapKind.edgeSeaFromCells ? boxSea : worldEdgeSea();
  return edgeSeaParams(sea, worldView.worldCopy.size, { x: 0, y: 0, z: 0 });
}
// A small map's sea past its walls (boxSea, build), for the sky pass, in the
// box's grid cells (its origin is 0: one window over its whole grid).
function boxSeaParams() {
  if (!mapKind.edgeSeaFromCells || !sim) return null;
  return edgeSeaParams(boxSea, [sim.g.nx, sim.g.ny, sim.g.nz], sim.origin);
}
// The realistic views' sky, first in the scene pass, behind the world's march and the meshes. A
// small map's box stands under it, with the sea past its walls (sea: boxSeaParams); a big map's
// world stands under it with the sea past the world's edge (worldSea). Rays that leave the world
// show it. A big map's far view drew the sky, the open sea and the far world in its pass before
// this one (farPass): the sky isn't drawn twice.
function drawSkyFor(rp, view, sea) {
  if (!isMaterialView(view)) return;
  if (mapKind.boxFrame) { overlays.drawSky(rp, sea); return; }
  const far = farDrawn;
  farDrawn = false;
  if (far) return;
  overlays.drawSky(rp, worldSea(), sim.origin.toArray());
}
function drawScene(rp, p) {
  const g = sim.g, view = viewKeyOf(renderView);
  // the realistic view's box stands under the sky that lights it (B1: the page's navy gradient behind a
  // daylit scene disagreed with what its water and metal mirrored); the data views keep the page's sky
  // (and the sea past its walls where its water reaches them: boxSeaParams; the floor's seams don't show through it)
  const lit = mapKind.boxFrame && isMaterialView(view), sea = lit ? boxSeaParams() : null;
  const raster = fastRasterFrame() && worldView.rasterPrepared;
  const gridOpacity = Math.min(1, post.renderScale * pixelRatio);   // fade as one scene pixel widens past a CSS pixel
  if (!raster) drawSkyFor(rp, view, sea);
  if (mapKind.boxFrame && !raster) overlays.drawGrid(rp, { model: floorGrid.matrixWorld, opacity: gridOpacity, lit, sea });
  frameWires.sceneBelow(rp);
  if (blocks) {
    // the blocks renderer (gfx/blocks.js): the opaque faces and a box's floor,
    // what draws above the volume, then the translucent faces
    const marchNear = pov?.marchNear ?? 0;
    volumeDrawn = !testNoVolume && blocks.drawOpaque(rp, { marchNear, floor: mapKind.boxFrame });
    if (!volumeDrawn && !testNoVolume) wakeWhen(blocks.ready);
    frameWires.sceneAbove(rp);
    if (volumeDrawn) blocks.drawTranslucent(rp, { marchNear });
    if (mapKind.boxFrame) overlays.drawEdges(rp, { size: [g.nx, g.ny, g.nz], scale: post.renderScale, lit });
    brush.draw(rp);
    return;
  }
  volumeDrawn = drawVolume(rp, p);
  if (mapKind.boxFrame && raster) overlays.drawGrid(rp, { model: floorGrid.matrixWorld, opacity: gridOpacity, lit, sea });
  frameWires.sceneAbove(rp);
  if (mapKind.boxFrame) overlays.drawEdges(rp, { size: [g.nx, g.ny, g.nz], scale: post.renderScale, lit });
  brush.draw(rp);
}

// One lighting system (docs/seamless-world.md): a frame whose view the world march draws is lit by
// L's world lighting alone (gfx/worldLight.js), its meshes, flying matter and hands too
// (gfx/meshLight.js, gfx/nativeParticles.js, pov/viewmodel.js read app.worldLight). The window's
// derived passes, sun shadow map and GI would run for nothing drawn: the compute hook skips them.
// Same look (data views, Plain, the rolling log's curved view): those still march the window and
// keep its light (and windowLightStale has it rebuilt whole when they come back). Picks read
// physics' state, not the derived brick map; signs fall back to probing cells until it is fresh.
let windowLightStale = false;
let testWindowLight = false;   // __app.test.windowLight: the A/B
// whether `view` reads the window's sun shadow map (the world march's shadows are L's cascades)
function windowShadows(view, curved) { return viewShadows(view) && (testBoxMarch || !worldView?.draws(view, curved)); }
function worldLit() {
  return !testWindowLight && !blocks && !testBoxMarch && !!worldView?.draws(viewKeyOf(renderView), !!warpNow()?.k);
}

// This view frame's kind (gfx/meshFrames.js): 'full', or while only three's
// meshes move, 'capture' (the scene drawn without them first, and kept) and
// then 'meshes' (the kept scene, the meshes over it: no volume, no far field)
let frameMode = 'full', frameMeshKinds;
// post.render's hooks (gfx/post.js), made once
const frameHooks = {
  prepare: (p) => {
    // (the kept scene is for other targets: post's sizes changed with this frame's settings)
    if (frameMode === 'meshes' && !meshFrames.fits(p)) { meshFrames.drop(); frameMode = 'full'; }
    const fv = frameValues(camera, renderView, p.jitter);
    const written = writeFrameUniforms(gpu, fv);
    worldView?.writeUniforms(fv, written);   // (the same values in world cells, the camera and settings shared: gfx/worldView.js)
    if (usesFarField()) {
      wire('world')?.prepareFar(ctx);
      if (win?.far) {
        win.far.light = worldView?.light ?? null;
        win.far.viewBehind(true, !!frameDetail.DETAIL_FAR_FULL);
      }
    }
    frameBoxed = marchBoxed(viewKeyOf(renderView), !!warpNow()?.k);
    frameCut = win?.cutBox ?? null;
  },
  // E1's work that reads FrameUniforms, after it is written: the derived
  // passes, the shadow map (views that read it), GI (the realistic view), the
  // wires' upkeep, the picks asked for this tick
  compute: () => {
    if (blocks) {
      // nothing that only feeds the march: the faces again if the state or the window moved
      prof.phase('blocks');
      blocks.update({ sun: SUN, cutaway: localCutaway() });
    } else if (frameDerived && worldLit()) {
      windowLightStale = true;   // (L lights this frame and everything in it: worldLit)
    } else if (frameDerived) {
      // back on the window's light after frames without it: every brick, tile and probe over
      if (windowLightStale) { windowLightStale = false; sim.changedAll = true; if (derived) derived.shadowFull = true; sim.resetGI(); }
      prof.phase('derived');
      sim.updateBricks();
      if (viewShadows(viewKeyOf(renderView))) {
        prof.phase('shadow');
        if (!vol.recordShadow()) wakeWhen(vol.shadowReady());   // (its kernel builds: the derived key moves when it is ready)
      }
      if (isMaterialView(renderView)) {
        prof.phase('gi');
        sim.updateGI(SUN, vol.shadowTextures, vol.shadowRes);
      }
    }
    // the world after physics' step: W writes back what physics changed, then F's fields and L's
    // lighting update for it, before the march draws (docs/seamless-world.md, "frame order")
    if (!blocks && worldView?.draws(viewKeyOf(renderView), !!warpNow()?.k)) {
      worldView.update(gpu.frame, { boxes: null, camera, sun: SUN,
        drawLo: win?.drawOrigin ?? null, cutCentre: frameCut?.centre ?? null, phase: prof.phase });
    }
    prof.phase('view');
    // (a mesh-only frame keeps what the wires drew into the scene pass: their upkeep for it too, the far field's prepass)
    frameWires.compute((w) => frameMode === 'meshes' && !!w.scene);
    if (!blocks) vol.recordCensus(renderView, { scanOptics: !fastRasterFrame() });   // (the scanned textures of what is in the grid: gfx/materialCensus.js)
    vol.recordPicks();
    worldView?.recordPicks();   // (a big map's god view aims at the whole map: gfx/worldView.js pick)
  },
  // (the blocks' faces are depth-tested against the meshes: no copy of their depth for the volume's cut)
  opaque: (p) => {
    // the kept scene, then the opaque meshes over it, depth-tested against its depth
    farDrawn = false;
    if (frameMode === 'meshes' && meshFrames.restore(p)) { threeMeshes(p, false, camera, false, frameMeshKinds); return true; }
    if (frameMode === 'meshes') frameMode = 'full';
    const raster = fastRasterFrame();
    // On a capture frame the opaque meshes go over the kept scene in the meshes hook.
    const drew = frameMode !== 'capture' && threeMeshes(p, false, camera, true, frameMeshKinds);
    if (drew && !blocks && !raster) cut.capture(p.sceneTarget.depth);
    worldPrepass(p, undefined, undefined, undefined, drew);
    return raster ? drew : farPass(p, drew);
  },
  draw: (rp, p) => { if (frameMode !== 'meshes') drawScene(rp, p); },
  meshes: (p) => {
    if (frameMode === 'capture') {
      // the scene as drawn, before the meshes, kept; then the opaque meshes over it
      if (volumeDrawn) meshFrames.capture(p); else meshFrames.drop();
      threeMeshes(p, false, camera, false, frameMeshKinds);
    }
    threeMeshes(p, true, camera, false, frameMeshKinds);
  },
  overlay: frameWires.hasOverlay ? (rp) => frameWires.overlay(rp) : undefined,
};

// Mesh-only frames (gfx/meshFrames.js; docs/webgpu.md K3): this view frame's
// kind. Only while three's meshes are what moved, there are meshes, the
// derived passes didn't run, and no wire animates anything but meshes (the
// POV body, a session, particles, foam: wire `meshesOnly` marks one that animates only meshes);
// the kept scene goes with any change of the view key but its meshes, a
// wake, the detail variant or the grid.
let viewSeen = -1, stillSeen = -1, meshesMoved = false, lastFrameMode = 'full';
let frameDetailSeen = null, frameDetailV = 0;   // (the detail variant drawn, the last frame's: a new one is a new scene)
function planMeshFrame(runDerived) {
  if (frameDetail !== frameDetailSeen) { frameDetailSeen = frameDetail; frameDetailV++; }
  if (!frameMeshKinds.opaque && !frameMeshKinds.transparent) { meshFrames.release(); return 'full'; }
  // Opaque props belong to the raster optics input. A cached background with
  // new props drawn over it cannot reproduce transmission; transparent-only
  // meshes still use the cache, as does the legacy march.
  if (runDerived || blocks || testNoVolume || (fastRasterFrame() && (frameMeshKinds.opaque || worldView.mesh.busy || worldView.worldCopy.pendingChanges)) || live.some((w) => !w.meshesOnly && w.busy?.(ctx))) {
    meshFrames.drop();
    return 'full';
  }
  return meshFrames.plan(`${sim.id}|${viewKey.still}|${pacer.wakes}|${frameDetailV}`, { moved: meshesMoved, settle: pacer.viewSettle });
}

// The simulation's clock as the view draws it (FrameUniforms' simClock and
// the clouds' drift: the ripples, rising gas, the cloud deck and its
// shadows): it holds while the scene is kept (capture and mesh-only frames,
// gfx/meshFrames.js), as a sleeping view's does (deep idle), and goes on from
// there, so nothing jumps forward when the view is drawn in full again.
const SIM_CLOCK_WRAP = 1 << 20;   // (gfx/uniforms.js's)
let clockSim = null, clockAt = 0, clockLag = 0;
// (in V1 steps under either engine, and the partial tick a V2 frame between ticks has reached: v2/host.js viewStepClock)
function viewClock(held) {
  const now = viewStepClock(sim);
  if (sim !== clockSim) { clockSim = sim; clockAt = now; clockLag = 0; }
  if (held) clockLag += Math.max(0, now - clockAt);
  clockAt = now;
  clockLag = Math.min(clockLag, now);
  if (!clockLag) return;
  const t = now - clockLag;
  gfxUniforms.uSimClock.value = t % SIM_CLOCK_WRAP;
  cloudShift(t, gfxUniforms.uCloudShift.value);
}

// A native host waits for its pipelines while they build; nothing else steps the grid.
  // Remote replicas tick nothing; a replica presents its owner's native cells (v2Replica).
// (declarations: the tool picker asks before this line has run)
function v2Box() { return !mp.replica; }
// A V2 guest's replica: its owner holds the host's frames (net/codec.js unpack) for the renderer, active
// but never ticked, so the guest draws native cells and its own particles' renderer (wire/rays.js).
function v2Replica() { return mp.replica && !!physicsV2; }
// The ticks of game time a replica's frame stands for (it runs none): its tools' and body's clocks read
// them as a host's read its ticks (ctx.nativeToolSteps), at the host's 60 Hz with the same catch-up cap.
let replicaAcc = 0;
function replicaToolSteps(dt, speed) {
  if (settings.paused) { replicaAcc = 0; return 0; }
  const max = Math.max(1, Math.ceil(2 * speed));
  replicaAcc += dt * HOST_HZ * speed;
  const n = Math.min(Math.floor(replicaAcc), max);
  replicaAcc = n === max ? 0 : replicaAcc - n;
  return n;
}
  function v2Status() {
    return nativeReadiness(sim, { world: mapKind.streamed, pov: !!pov?.active, guest: mp.replica });
  }
function v2Active() { return v2Box() && v2Status().ready; }
// The simulation records nothing per tick (V2's own rest: v2/host.js), so ticking it is pointless.
const simAsleep = () => v2Active() && v2Running && physicsV2.asleep;

// the camera the toolbar shows: god view, or the body's first / third person
const camState = () => (!pov?.active || pov.mode === 'exiting' ? 'god' : pov.camera.third ? 'third' : 'first');
let camShown = '';
let loopCallbacks = 0;   // frames the loop has run (tools/idle-check.mjs: none while asleep)
let captureNext = null;  // test.renderOnce({ capture }): takes the next presented frame's canvas
let settledSleep = false;   // the last tick stopped the loop because the page had settled (deep idle)
// The animation frame: false stops the loop (deep idle, or graphics stopped, or a parked test page).
function frame(now) {
  loopCallbacks++;
  if (graphicsFailure || testParked) { loopSlept = true; return false; }   // (resume() wakes it; nothing restarts a stopped GPU)
  try {
    const keep = tick(now);
    loopSlept ||= !keep;   // (the fps readout leaves the sleep out: countHudRates)
    gpuLoss.settle();
    if (!keep && settledSleep) gpuLoss.sleep();   // (a loss from here on happened to a page with nothing to draw)
    return keep;
  } catch (error) {
    if (error !== graphicsFailure) { recordFrameError(error, loadBuild); throw error; }
    return false;
  }
}
// Shared with parked checkpoints: footprint uses the next render's resolution,
// including a directly edited upscale preset, rather than the previous frame's.
function syncRenderResolution(resolutionScale = post.settings.resolutionScale) {
  post.settings.resolutionScale = resolutionScale;
  post.settings.upscale = presetOf() * DEVICE_RATIO / pixelRatio;
  post.settings.adaptive = presetOf() < 1;
  post.settings.floor = UPSCALE_FLOOR * DEVICE_RATIO / pixelRatio;
}

function updateFrameDetail() {
  volume.updateMatrixWorld();
  camGrid.copy(camera.position).applyMatrix4(invVol.copy(volume.matrixWorld).invert());
  return baseDetail();
}

// The canvas's page rect, read again only after a resize (the first-person readout sits at its centre)
let canvasRectSeen = null;
addEventListener('resize', () => { canvasRectSeen = null; });
const canvasRect = () => (canvasRectSeen ??= canvas.getBoundingClientRect());


// One tick: input, the steps, and, when due, a presented frame. Returns
// whether the loop should go on (false: nothing to do until something wakes it).
function tick(now, renderOnly = false) {
  if (graphicsFailure) throw graphicsFailure;
  const tickStart = performance.now();   // (the slow-view record's CPU time: gfx/slowViews.js)
  // A terrain handoff drains GPU snapshots/restores, but no state writer may
  // run meanwhile (paused alone still allows tools, scripts and stepOnce).
  renderOnly ||= !!ctx.descent?.terrainPending || checkpointRestoring();
  settledSleep = false;
  if (!coreReady && !(mapKind.stepKernelsLater && worldDrawReady)) return false;   // (the grid's pipelines wake the loop when they are built)
  // A big map before its simulation's step kernels are built (build: worldDrawReady): its World
  // load and first frame go on, and nothing writes the state till they are (no step, stroke or hook).
  const simPending = !coreReady;
  renderOnly ||= simPending;
  if (!renderOnly && capCheck.feed(now, lastIdle)) hud.toast(CAP_NOTICE, { kind: 'hint', ms: CAP_NOTICE_MS });
  const t0 = performance.now();
  lastIdle = false;
  // not due: too soon after the last (MAX_FPS), or the GPU still has its frames in flight (B3)
  if ((!renderOnly || ctx.descent?.terrainPending || checkpointRestoring() || simPending) && (gpu.inFlight >= gpu.maxFramesInFlight || !pacer.due(now))) { lastIdle = performance.now() - t0 < CAP_IDLE_MS; return true; }
  if (prof.on !== settings.profiler) applyProfiler();
  applyOutputRatio();
  prof.beginFrame(now);
  if (!renderOnly) clock.update(now);
  const frameDt = renderOnly ? 0 : clock.getDelta();
  const dt = Math.min(frameDt, DT_MAX);
  // Measure real rendering time: the animation cap hides improvements below 10 fps.
  if (!renderOnly && renderedLast && post.settings.taa && frameDt > 0) autoRes.update(frameDt, clock.getElapsed());
  // Set before pacing's view key so a scale change always schedules a render.
  post.settings.resolutionScale = autoRes.scale;
  // (where it can lower the scale: under an upscaling preset, TAA on; and while this client's physics runs,
  // whose governor gives way to drawing by the same times, at native too. Off for the tools that freeze
  // the scale for stable timings: autoRes.enabled)
  gpu.timing.background = autoRes.enabled
    && ((!!post.settings.taa && !!post.settings.adaptive) || (!settings.paused && v2Active()));
  ctx.renderOnly = renderOnly;

  if (!renderOnly) {
    const cam = camState();
    if (cam !== camShown) toolbar.setCamera(camShown = cam);
    const nativeSpeed = settings.steps / DEFAULTS.steps;
    // (the ticks nativeHostSteps will run below: v2/host.js frameTicks)
    ctx.nativeToolSteps = v2Box() ? (!v2Active() || settings.paused ? 0 : frameTicks(physicsV2.acc ?? 0, dt, nativeSpeed).n)
      : v2Replica() ? replicaToolSteps(dt, nativeSpeed) : null;
    for (const w of live) {
      if (ctx.descent?.terrainPending) break;
      if (!mp.replica || w.name === 'pov' || w.name === 'mp') w.beforeStep?.(ctx, sim.nativeTransition || sim.nativeTransitionError ? 0 : dt);
    }
    // The switch can start in the hooks above: gate the very same tick too.
    if (ctx.descent?.terrainPending) { renderOnly=true; ctx.renderOnly=true; }
    if (!renderOnly) {
    // (after the body's update, which can leave it: then the god view moves this tick)
    if (!pov?.active) {
      rig.update(dt);
      controls.update();
    }
    if (workFocus && (!worldAim() || (!painting && !parked && !shapeDrag && !pendingShape
      && Math.hypot(eyeColumn()[0] - workEye[0], eyeColumn()[1] - workEye[1]) > WORK_FOCUS_RELEASE * sim.g.nx))) workFocus = null;
    for (const w of live) w.follow?.(ctx, dt);   // the world's window following the focus
    replayParked();
    submitShape();
    updatePresentation();   // (after the camera and the window: the bend is anchored beneath the eye)
    updateBrush();

    prof.phase('paint');
    if (selectedMode === 'factory' || ctx.industry?.building) painting = false;
  if (painting && brushValid && (!mapKind.streamed || inWindow(brushCenter))) {
      const paints = brushPaints();
      if (paints > 0) {
        tmpV.copy(brushCenter).add(sim.origin);   // world cells
        // (the brush's motion since its last paint, shared by this frame's paints: the push a game step V1's gives)
        const wind = windFromValid ? [(tmpV.x - windFrom.x) / paints, (tmpV.y - windFrom.y) / paints, (tmpV.z - windFrom.z) / paints] : null;
        windFrom.copy(tmpV);
        windFromValid = true;
        const stroke = { ...brushStroke(strokeTool), wind };
        for (let i = 0; i < paints; i++) paintStroke(stroke);   // (a guest's: the host paints it)
        strokePainted = true;
      }
    } else windFromValid = false;
    // (the button went up before this tick: its one paint; a big map's click past the window waits for it there)
    if (releasePending && heldCenter && !strokePainted && performance.now() - heldAt > WORK_ARRIVAL_MS) {
      hud.toast('The simulation didn\'t get there in time. Try again', { kind: 'error' });
      heldCenter = null;
    }
    if (releasePending && (strokePainted || !heldCenter)) { painting = releasePending = false; heldCenter = null; }
    }
  }
  prof.phase('sim');
  if (physicsV2?.isReady) {
    // (a replica's owner stays the presentation owner: the host's frames are its cells)
    physicsV2.activate();
  }
  const stepping = !renderOnly && !mp.replica && (!settings.paused || stepOnce);
  ctx.stepping = stepping;
  if (!renderOnly && !mp.replica) scripts?.tick();   // event.tick: every frame, paused too (TPT)
  let stepped = settings.steps;
  if (stepping && v2Box()) {
    // v2: a fixed 60 Hz tick on game time, Speed scaling it (4 steps a frame is 1×); none while it rests
    // Intentional (V2 design, docs/v2.md §5.1): one 60 Hz game clock, so a slow or fast frame rate
    // no longer changes the world's speed as V1's settings.steps a frame does; equal at 60 fps.
    stepped = 0;
    const accFrom = physicsV2?.acc ?? 0;
    if (v2Active()) {
      if (!v2Running) { physicsV2.activate(); v2Running = true; }
      // (a resting box ticks its clock and hooks and records nothing, as V1's idle steps: v2/host.js)
      // (the governor: physics' share of the frame, a tick a stage at a time; past it game time slows, the
      // frame rate holds: v2/host.js. stepped: the ticks this frame ended)
      stepped = nativeHostSteps(physicsV2, dt, { speed: settings.steps / DEFAULTS.steps, once: stepOnce && settings.paused,
        before: nativeBeforeStep,
        after: nativeAfterStep,
        governor: physicsGovernor,
      });
    }
    if (DAY.running) day.clock += stepped * LEGACY_STEPS_PER_TICK; // the day is tuned in V1 steps
    // the scene's animations (perk orbs, arena banners) on game time with the partial tick, as the
    // view's clock (v2/host.js partialTick): every frame at any Speed, not a jump each tick
    animTime += Math.max(0, stepped + (physicsV2?.acc ?? 0) - accFrom) / HOST_HZ;
    stepOnce = false;
  } else if (!renderOnly && mp.isGuest && DAY.running) day.clock += settings.steps;   // guests don't step: keep the day going at their own rate
  // The V1 steps this frame ran, a native tick being LEGACY_STEPS_PER_TICK of them: the HUD's steps/s
  // and the profiler's per-step costs count V1's steps under either engine (V2's ticks read ~60 for
  // V1's ~240, the sim seemingly at a quarter rate).
  const legacyStepped = !stepping ? 0 : stepped * LEGACY_STEPS_PER_TICK;
  // A frame between two ticks of an awake box (Speed under 1×: a tick every 2nd to 4th frame) is still
  // drawn: its clock and its flying matter move on the partial tick (v2/host.js viewStepClock,
  // particleLagSeconds), as V1's frame of steps moves its world (it drew the same image until the tick).
  // Intentional (decided under the user's delegation, 2026-10-22): the grid's own cells still change once
  // a tick, 15 times a second at Speed 1: a V2 tick is the smallest unit of cell motion (one block-pass
  // offset, whole-cell column falls, one pair cycle: v2/physics.js _tick), so there is no state between two
  // to draw, and a sub-tick of game time would change what the physics does.
  const betweenTicks = v2Box() && v2Running && stepping && stepped === 0 && !physicsV2.asleep;
  ctx.nativeStepped = v2Box() ? (stepping ? stepped : 0) : null;
  ctx.stepping = stepping && (!v2Box() || stepped > 0);
  if (!renderOnly && stepping && stepped > 0) { nativeRayStroke = null; releaseHeldNativeRays(sim); }
  if (!renderOnly && !mp.replica) scripts?.endFrame();
  updateSun();
  if (!ctx.descent?.terrainPending && !simPending) for (const w of live) if (!mp.replica || ['pov', 'mp'].includes(w.name)) w.afterStep?.(ctx, dt);   // lightning, the session, the meshes
  if (settings.time !== timeShown) {
    timeShown = settings.time;
    if (settingsPanel.isOpen) settingsPanel.sync();
  }
  prof.phase('other');
  const worldChanged = sim.version !== lastVersion;
  if (worldChanged) autoRes.wake();
  lastVersion = sim.version;
  // Keep animation time tied to simulation, not the test preview's draw rate.
  if (worldChanged) viewTime += dt;
  if (renderOnly) updatePresentation();
  const present = renderOnly || pacer.present(now, wantFrame());
  if (present) {
    // CPU-only inspection, before scheduling derived work: a late-ready view
    // can reset GI here and must start its settling passes in this same frame.
    // Uniform uploads and scene hooks stay draw-only for post-only reuse.
    syncRenderResolution();
    frameDetail = updateFrameDetail();
    selectRenderView();
  }
  // Set before viewKey: changing source style invalidates the cached image.
  const crueltyDisplay = selectedMode === 'crueltySquad' && isMaterialView(renderView);
  if (post.settings.cruelty !== crueltyDisplay) {
    post.settings.cruelty = crueltyDisplay;
    post.reset(); // Never blend temporal history across source-style transitions.
  }
  let runDerived = false, runView = false;
  runDerived = present && pacer.derived(
    `${sim.id}:${sim.version}|${SUN.x},${SUN.y},${SUN.z}|${KEY_LIGHT}|${renderView}|${gfx.smoothing}|${detailVersion}|${vol.shadowState}|${giBuilt}|${blocksOn}|${vol.format}|${vol.packetShadowKey}`);
  const viewV = present ? viewKey(camera, scene, pixelRatio, innerWidth, innerHeight,
    `${win?.far?.chunksDrawn}|${brushKey(brush, toolById(shapeDrag?.tool ?? settings.tool).color)}|${!!shapeDrag?.draft.hollow}|${presentation.key}|${vol.format}|${sliceRevision}`,   // far field, brush (including a shell's edge-only styling), bend, cutaway slice
    viewSettings, gfx, post.settings) : viewSeen;
  const viewChanged = viewV !== viewSeen;
  runView = present && pacer.view(viewV, runDerived || wantFrame() || betweenTicks);
  // Adaptation is scheduled separately below: forcing the view here would
  // restart TAA settling on every exposure update, forever until eyes settle.
  // three's meshes moved, and nothing else in the key (gfx/meshFrames.js), since the last view frame
  if (pacer.takeMeshWake() || (viewV !== viewSeen && viewKey.still === stillSeen)) meshesMoved = true;
  viewSeen = viewV;
  stillSeen = viewKey.still;
  if (present && !runView && autoRes.recover(clock.getElapsed())) {
    post.settings.resolutionScale = autoRes.scale;
    pacer.wake();   // settle the final full-quality still; don't wake auto resolution
    runView = true;
  }
  let postOnly = false;
  if (present && !renderOnly && !runView && post.adapting) {
    if (canPostFrame({ renderOnly, runView, runDerived, settled: pacer.settled, viewChanged,
      worldChanged, meshesMoved, pointerDirty: pointerPickDirty, painting, povActive: pov?.active,
      busy: live.some((w) => w.busy?.(ctx)) })) {
      prof.phase('post');
      postOnly = post.render(null, camera, null, dt,
        { postOnly: true, viewmodel: ctx.viewmodel, glow: ctx.glow });
    }
    // Failed validation records nothing; run all full-frame preparation and
    // picks below in this same tick. Raw/night/meter/held tools stay full.
    runView = true;
  }
  if (!renderOnly) renderedLast = runView;
  // Picking is input work, not presentation: a preview must keep it responsive.
  // (Asked for before the frame, so the frame's compute pass marches it.)
  if (!renderOnly && (pointerPickDirty || (!postOnly && (runView || pov?.active || testMode === 'preview')))) requestPick();
  if (runView && !postOnly) {
    prof.phase('view');
    updateGfxUniforms(sim, SUN, KEY_LIGHT);   // (runDerived implies runView)
    frameMeshKinds = collectThreeMeshes(camera);
    frameMode = renderOnly ? 'full' : planMeshFrame(runDerived);
    meshesMoved = false;
    viewClock(frameMode !== 'full');   // (before the wires read it: the meshes' light under the clouds)
    frameWires.lighting();   // a world scene's ambient and torches
    frameWires.beforeView(dt);   // the world's far field, signs, the held tool
    // (the blocks' faces are radiance, as the material views'; data views are finished colours)
    post.settings.raw = blocks ? false : !isMaterialView(renderView);
    post.settings.sprintBlur = sprintBlurNow(dt);
    // beforeView hooks may edit presentation settings; retain the final sync.
    syncRenderResolution();
    gfxUniforms.uNearGI.value = settings.nearGI;
    gfxUniforms.uGlowLights.value = settings.glowLights;
    gfxUniforms.uCaustics.value = settings.caustics;
    gfxUniforms.uReflections.value = settings.reflections;
    gfxUniforms.uBending.value = settings.bending;
    frameDerived = runDerived;
    post.render(frameHooks, camera, null, dt, { viewmodel: ctx.viewmodel, glow: ctx.glow });   // its passes after the scene count as 'post'
    // (a mesh-only frame doesn't measure what rendering costs: auto resolution skips it)
    if (frameMode === 'meshes' && !renderOnly) renderedLast = false;
    lastFrameMode = frameMode;
    frameMode = 'full';
    // (a test's capture: the canvas texture is this frame's only until the task ends)
    if (captureNext) { const c = captureNext; captureNext = null; c(post.capture()); }
    prof.phase('other');
  }
  if (postOnly) {
    // Exposure-only frames cannot measure scene rendering cost, advance the
    // scene clock, or recapture mesh motion. Capture the freshly composited canvas.
    renderedLast = false;
    lastFrameMode = 'post';
    if (captureNext) { const c = captureNext; captureNext = null; c(post.capture()); }
    prof.phase('other');
  }
  // The HUD's rates
  if (!renderOnly) countHudRates(present && !runView, frameDt, dt, legacyStepped, performance.now() - tickStart);
  // a frame that drew the view at TAA measures what rendering costs: its GPU time (as it lands) steers the scale
  if (!renderOnly && renderedLast && post.settings.taa) autoRes.drawn(gpu.frameNo + 1);
  gpu.endFrame();   // this tick's command buffer, if it recorded anything (B3)
  // a map switched in-game is on screen: its load watch ends (loadWatch.js)
  if (loadWatch.active && runView) loadWatch.onScreen();
  if (runView) {
    if (wantShot) { wantShot = false; saveScreenshot(); }
    for (const fn of frameWaiters.splice(0)) fn();
  }
  if (renderOnly) { prof.endFrame(0); return true; }

  const povReadout = pov?.active ? pov.readout : null;   // the held tool's (the trowel's), else what the crosshair is on
  if (povReadout) {
    // (the canvas's rect as the last resize left it: reading it here forced a layout every frame after the HUD's writes)
    const r = canvasRect();
    hud.showReadout(r.left + r.width / 2, r.top + r.height / 2, povReadout);
  } else if (!pov?.active && pointerInside && !uiHover && (shapeDrag || pendingShape)) {
    const info = shapeDrag ?? pendingShape;
    const item = toolById(info.tool ?? info.stroke.tool);
    hud.showReadout(pointerClient[0], pointerClient[1], { name: item.name, color: item.color,
      note: pendingShape ? 'Waiting for simulation window…' : builderNote(shapeReadout(info.draft)) });
  } else if (!pov?.active && pointerInside && !uiHover && hover.valid && hover.id >= 0 && !painting) {
    const el = ELEMENTS[hover.id];
    hud.showReadout(pointerClient[0], pointerClient[1], { name: el.name, color: el.color, T: hover.T, P: hover.P });
  } else {
    hud.showReadout(0, 0, null);
  }
  // Deep idle (docs/webgpu.md F7): a presentable tick that drew nothing (so
  // auto resolution has had its say), with the view and the derived passes
  // settled, no steps that would record anything (paused, or certified idle),
  // no stroke, nothing waiting for a frame or adapting, no profiler and no
  // wire animating: the loop stops. Input, a setting, a write, a landed read
  // or a built pipeline wakes it.
  const wantsSteps = !mp.replica && (!settings.paused || stepOnce) && !simAsleep();
  const busy = wantsSteps || painting || !!pendingShape || wantFrame() || post.adapting || prof.on || live.some((w) => w.busy?.(ctx));
  settledSleep = present && !runView && pacer.settled && !busy;
  hud.setStats({ fpsV: fps });   // (null only before the first measured window)
  prof.endFrame(legacyStepped);
  lastIdle = !runView && !stepping && performance.now() - t0 < CAP_IDLE_MS;
  return !settledSleep;
}

// ---------------------------------------------------------------- the wires' view of the app (src/wire)
// What a subsystem's wiring reads and sets: the device, the grid, the scene,
// the UI, and the subsystems' slots, which the wires fill.
  ctx = {
  // J3's app: { gpu, three, sim, derived, scene, camera, settings, pacer, post } (three is the renderer, also as `renderer`)
  gpu, three: renderer, renderer, pacer, canvas, post, presenter, cut, overlays, brush, scene, camera, controls, rig, settings, DEFAULTS, SIZES, WORLDS,
  hover, day, sun: SUN, keyLight: KEY_LIGHT, toolGun, camGrid, sceneByKey,
  threeMeshes, usesFarField,
  get sim() { return sim; }, get derived() { return derived; }, get vol() { return vol; }, get volume() { return volume; },
  get worldView() { return worldView; },
  get worldLight() { return worldLit() ? worldView.light : null; },   // L, on frames it lights alone (worldLit)
  // the engine, as __app reports it (src/wire/saves.js captures and restores it)
  get physics() { return window.__app?.physics; },
  get renderView() { return renderView; },
  get scale() { return scale; }, get anchor() { return anchor; }, get worldMode() { return worldMode; }, get mapKind() { return mapKind; },
  get win() { return win; }, set win(v) { win = v; },
  get worldSeed() { return worldSeed; }, set worldSeed(v) { worldSeed = v; },
  // A box host's frame on a guest (wire/mp.js commitFrame): the sea past the
  // walls from the cells it brings, idAt(x, y, z) their ids. The guest sees
  // what the host's load found (boxSea): a new one only when the water's level
  // at the edge changes (another map), not as waves lift a cell of it.
  boxSeaFrom(idAt) {
    if (!mapKind.edgeSeaFromCells) return;
    const found = boxEdgeSea(idAt, [sim.g.nx, sim.g.ny, sim.g.nz]);
    if (!found || !boxSea || found.sea !== boxSea.sea) boxSea = found;
  },
  get worldFocus() { return worldFocus; }, set worldFocus(v) { worldFocus = v; },
  get workFocus() { return workFocus; },   // (the god view's work spot: wire/world.js godFocus)
  workAt(x, z) { if (!worldAim()) return false; workAt(x, z); return true; },
  actionRay: () => gridRay(),
  get villageFocus() { return villageFocus; },
  villageSpawn,
  withVillageFocus(at, valid, visit) {
    const world = win, epoch = modeEpoch;
    return withCityBusFocus({ world, at,
      valid: () => win === world && modeEpoch === epoch && selectedMode === 'animalCrossing' && valid(),
      getFocus: () => villageFocus, setFocus: value => { villageFocus = value; pacer.wake(); },
      move: () => wire('world')?.moveWindow(ctx), visit,
    });
  },
  get pov() { return pov; }, set pov(v) { pov = v; },
  get mp() { return mp; }, set mp(v) { mp = v ?? OFFLINE; },
  get signs() { return signs; }, set signs(v) { signs = v; },
  get builds() { return builds; }, set builds(v) { builds = v; },
  get spawners() { return spawners; }, set spawners(v) { spawners = v; },
  get perkOrbs() { return perkOrbs; }, set perkOrbs(v) { perkOrbs = v; },
  get arenaMarkers() { return arenaMarkers; }, set arenaMarkers(v) { arenaMarkers = v; },
  get lightning() { return lightning; }, set lightning(v) { lightning = v; },
  get scripts() { return scripts; }, set scripts(v) { scripts = v; },
  get descent() { return descent; }, set descent(v) { descent = v; },
  get arenaLayout() { return arenaLayout; }, set arenaLayout(v) { arenaLayout = v; },
  get lastShrine() { return lastShrine; }, set lastShrine(v) { lastShrine = v; },
  get painting() { return painting; }, set painting(v) { painting = v; },
  get pointerInside() { return pointerInside; }, get uiHover() { return uiHover; },
  get brushValid() { return brushValid; }, get brushCenter() { return brushCenter; },
  industry: null,
  get menuPick() { return menuPick; }, get gamemode() { return selectedMode; },
  get animTime() { return animTime; }, get graphicsFailure() { return graphicsFailure; },
  // the animation clock as the far field's uniform-like reader takes it ({ value })
  viewTimeUniform: { get value() { return viewTime; } },
  // set by wires per tick: whether it stepped, a renderOnly (test) frame, the held tool's targets (F3)
  stepping: false, renderOnly: false, viewmodel: null, glow: null,
  // a match picked with the map: the bots' module loads during the first frames
  bootMatch: !!(bootMap && launch.mode && launch.mode !== 'sandbox' && launch.mode !== 'noita'),
  // the UI
  get hud() { return hud; }, get dock() { return dock; }, get toolbar() { return toolbar; }, get settingsPanel() { return settingsPanel; },
  get scoreboard() { return scoreboard; }, get prof() { return prof; }, actions,
  // the app's own
  build, setSize, setGrid, openMap, loadPreset, resetSpawners, placeVolume, homeOver, inWindow, pickedNow, pickRay,
  clearCheckpoint, checkpointRestoring,
  cutawayEnabled: () => cutaway.enabled,
  rebuildWorldCopy: () => wire('world')?.buildWorldCopy(ctx, win),
  get boxSea() { return boxSea; }, set boxSea(v) { boxSea = v; },
  inspectElement: (key) => elementInspector.show(key),
  getScenePlaques: () => {
    const manifest = !mp.replica && mapKind.presets && PRESET_PLAQUES.get(settings.preset);
    return manifest ? (savedScenePlaques ?? manifest().plaques) : null;
  },
  setScenePlaques: (records) => { savedScenePlaques = decodeScenePlaques(records); },
  // the presentation effect (gfx/presentation.js: wires bend their draws with it) and a grid point where it shows it
  presentation, presentationPoint,
  setMode: startMode,
  isTyping, selectTool, leaveBuild, setPaused, setRadius, setSimMode, setSimModes, resetSimModes, simModeLock,
  updateSun, save, camState, onNextFrame,
  requestRender: () => pacer.wake(),
  wakeLoop, // Completion wakes do not refill temporal settling.
  // only three's meshes changed (the NPCs: wire/pov.js): a frame, which may keep the volume's scene (gfx/meshFrames.js)
  requestMeshFrame: () => pacer.wakeMeshes(),
};

// ---------------------------------------------------------------- boot
// The start menu's loading screen comes down once the first map is on screen:
// a frame after the first frame, and in a world once its window has filled (or
// after a while, whatever it's doing). A team gamemode picked with it starts
// behind the loading screen first (the body drops in, the bots are built and
// compiled), so the screen comes down on the match running, not on the hitches
// of setting it up.
const READY_POLL_MS = 100;
const READY_WAIT_MS = 20000;
const MATCH_WAIT_MS = 30000;   // the longest the loading screen waits on a match starting (a cold pipeline build)
function bootReady(pending = null) {
  const t0 = performance.now();
  let settled = !pending;   // (a save picked on the menu: it loads first)
  pending?.finally(() => { settled = true; });
  loadWatch.start(bootMap?.key ?? settings.scene ?? settings.size, { step: 'building the map' });
  const check = async () => {
    if (graphicsFailure || launch.startupError) return;   // (stopGraphics flagged a failure; a cancelled start isn't one)
    // (and, a big map's, the simulation's step kernels: till then its loop ticks render-only)
    loadWatch.step('generating the world');
    if (((mapKind.streamed && !win.loaded) || !settled) && performance.now() - t0 < READY_WAIT_MS) {
      if (mapKind.streamed && !win.loaded) launch.progress?.('world');   // (the loading screen's step: its passes compile, then it generates)
      setTimeout(check, READY_POLL_MS);
      return;
    }
    mark('first-frame');
    if (bootMap && launch.mode && launch.mode !== 'sandbox' && pov?.game) {
      launch.status?.(launch.mode === 'noita' ? 'Dropping in' : 'Picking the teams');
      loadWatch.step('starting the match');
      const match = startMode(launch.mode, { fresh: true }).catch((err) => console.error('The match failed to start', err));
      await Promise.race([match, new Promise((r) => setTimeout(r, MATCH_WAIT_MS))]);
    } else if (bootMap) await startMode(params.get('mode') ?? launch.mode ?? 'sandbox');   // authored first-person entrances finish before loading ends
    if (graphicsFailure || launch.startupError) return;
    mark('ready');
    loadWatch.done();
    launch.ready?.();
  };
  requestAnimationFrame(() => requestAnimationFrame(check));
}

// Everything the current view demands is built (docs/webgpu.md B5), including
// close-up/curved detail for parked captures, plus all native and pending work.
async function allReady() {
  for (;;) {
    const s = sim, v = vol;
    await coreWait;
    if (s !== sim || v !== vol) continue;
    const view = viewKeyOf(settings.view);
    if (blocksOn) {
      if (blocks) await blocks.ready;
      await gpu.settled();
      if (graphicsFailure) throw graphicsFailure;
      if (s === sim && v === vol && coreReady && blocksOn) return;
      continue;
    }
    if (s !== sim || v !== vol || !coreReady) continue;
    applyOutputRatio();
    syncRenderResolution(autoRes.scale);
    const detail = baseDetail();
    const curved = !!warpNow()?.k, format = v.format;
    await Promise.all([viewReadyOf(view, detail, curved),
      ...(viewShadows(view) ? [v.shadowReady()] : []), giWait,
      // (and the flying matter's, which the first frame doesn't wait for: v2/physics.js dynamicsReady)
      ...(physicsV2 ? [physicsV2.ready, physicsV2.integrationReady, physicsV2.dynamicsReady] : [])]);
    await gpu.settled();
    if (graphicsFailure) throw graphicsFailure;
    if (s !== sim || v !== vol || format !== v.format || !coreReady || blocksOn || view !== viewKeyOf(settings.view) || curved !== !!warpNow()?.k) continue;
    applyOutputRatio();
    syncRenderResolution(autoRes.scale);
    if (detailKey(detail) === detailKey(baseDetail())) return;
    // Camera, resolution, switches or grid changed while awaiting compilation.
  }
}

try {
  for (const w of live) w.boot?.(ctx);   // the subsystems that outlive a grid (a session, signs, spawners)
  wired = true;
  // a guest gets the host's box (multiplayer.js): opening an invite in World starts in a box, not the world
  if (mp.joining && settings.size in WORLDS) settings.size = boxSize;
  // the boot map's gamemode's presentation effect before the grid is built, so
  // the build and the loading screen wait on the curved variants it draws (B5),
  // not on flat ones it won't (bootReady's startMode then selects the same)
  if (bootMap) presentation.select(resolveMode(mapOf(settings), selectedMode).effect ?? null);
  build();
  rig.setSpeed(settings.camSpeed);
  selectTool(settings.tool);
  setView(settings.view);
  setPaused(settings.paused);
  toolbar.setUndoEnabled(false);
  mark('app');
  // The pipelines this session draws with: warm from the start menu
  // (src/preload.js), or building now behind its loading screen.
  launch.progress?.('compile');
  // (a big map's loop starts without the simulation's step kernels: its World load goes on, tick)
  await worldDrawWait;
  if (graphicsFailure) throw graphicsFailure;
  window.__app = {
    get sim() { return sim; }, get derived() { return derived; }, get scale() { return scale; }, get signs() { return signs; }, get builds() { return builds; },
    // the grid's box (grid cells → scene: a three Object3D, its transform only) and its GPU volume (gfx/volume.js: pick, shadowTextures, pipelines)
    volume, get vol() { return vol; }, get shadowMap() { return vol.shadowTextures; },
    // the blocks renderer (gfx/blocks.js: stats, pipelines), the Plain view's; null in the others
    get blocks() { return blocks; },
    get pov() { return pov; },
    get descent() { return descent; },   // Descent's level switch (pov/descent/switch.js): level, index, inside, busy
    get spawners() { return spawners; },
    get perkOrbs() { return perkOrbs; },
    get scripts() { return scripts; },   // the console (src/console): .setOpen, .world
    get lightning() { return lightning; },   // the Lightning tool's and storms' bolts (src/lightning.js)
    weather,
    get elementWeather() { return ctx.elementWeather; },
    get lighthouse() { return ctx.lighthouse; },
    // the loaded arena's layout (spawns, flags, hills, siege core, shrines, vehicles: arenas/damValley.js), else null
    get arena() { return arenaLayout; },
    get win() { return win; },
    get worldView() { return worldView; },   // the seamless world's march, its world copy, fields and light (gfx/worldView.js)
    get worldLight() { return worldLit() ? worldView.light : null; },   // L, on frames it lights alone (worldLit)
    get lastGpuFailure() { return gpuLoss.last; },   // the last GPU failure's report, kept across reloads (gfx/gpuLoss.js)
    get lastFrameError() { return lastFrameError(); },   // the last uncaught frame error's report, kept across reloads (gfx/gpuLoss.js)
    get slowViews() { return slowViews.records; },   // what slow views cost and where the player looked, kept across reloads (gfx/slowViews.js)
    // world mode: start the world over with the window at `origin` (world cells)
    worldLoad(origin) {
      if (graphicsFailure) throw graphicsFailure;
      const w = wire('world');
      if (!w || !mapKind.streamed) throw new Error(`worldLoad: ${notYet('World maps')}`);
      w.worldLoad(ctx, origin);
    },
    setSize,         // switch the grid (a SIZES or WORLDS key), keeping the scene settings
    openMap,         // as the start menu's Start does (a maps.js key, a gamemode)
    current: currentMap,   // { map, mode } playing now
    get industry() { return ctx.industry; },
    get electronics() { return ctx.electronics; },
    actionRay: ctx.actionRay,   // same physical pointer ray used by controls
  presentation, setMode: startMode, // the gamemode's render-only effect (gfx/presentation.js): no map reload or simulation mutation
    pickRay, pickScreenRay: (ro, rd) => pickRay(ro, rd, true),   // a pick along a grid ray (pickScreenRay: as the screen shows it)
    undo,            // as ⌘Z does
    hud,             // toast(text, { kind }): GMod's notices (ui/notices.js)
    scoreboard,      // GMod's, on Tab (ui/scoreboard.js): show(v), shown, mine
    saveGame,        // as ⌘S does: resolves to the save's meta (saves/local.js), or null
    openSave,        // a local save's id, or a .tpt3d file's bytes: resolves to whether it loaded
    setSimMode,      // (key, value): as the drawer's Simulation switches do (simModes.js SIM_MODE_KEYS)
    setSimModes,     // ({ gravityMode, airMode, ambientHeat, edgeMode }): a world's, at once (a save's)
    // the physics: { mode: 'v2' (the only engine), active, readiness, capabilities, v2 (its PhysicsV2) }
    get physics() { return { mode: physicsMode, active: v2Active(), readiness: v2Status(), capabilities: sim.nativeCapabilities, v2: physicsV2 }; },
    fill: (req) => runFill(sim, req, { openSides: mapKind.fillOpenSides }),   // a flood fill on the current grid (editing.js runFill), for tools
    get worldFocus() { return worldFocus; }, set worldFocus(v) { worldFocus = v; },
    MOBILE, SUN, day, scene, settings, camera, controls, loadPreset, selectTool, setView, hover, renderer, rig, renderThumb, gfx, post, mp, autoRes, prof,
    gpu,           // the WebGPU device and its frame, stats, readback (src/gpu)
    physicsGovernor,   // physics' share of the frame: its stages' measured costs, the credit left (v2/host.js)
    // the volume's per-frame values that were uniforms (tools read them): its animation clock, the frame counter, the detail drawn
    // volumeDrawn: the last presented frame drew the volume (material transitions retain a ready view)
    // meshFrames: the last view frame's kind ('full', 'capture', 'meshes': gfx/meshFrames.js) and the kept scene's state
    view: {
      get time() { return viewTime; }, get frame() { return gfxUniforms.uFrame.value; }, get detailShown() { return detailKey(frameDetail); }, get volumeDrawn() { return volumeDrawn; },
      get renderView() { return renderView; },
      get meshFrames() { return { mode: lastFrameMode, ...meshFrames.state }; },
    },
    // the frame loop: asleep when settled (deep idle, F7); callbacks: animation frames it ran
    loop: {
      get asleep() { return loop.asleep; }, get callbacks() { return loopCallbacks; },
      get busy() { return live.filter(w => w.busy?.(ctx)).map(w => w.name); },
    },
    wires: Object.fromEntries(WIRES.map((w) => [w.name, w.ready])),   // which subsystems are ported (src/wire)
    applyDetail,   // after changing settings.detail_* by hand
    THREE,         // for tools
    requestRender: () => pacer.wake(),   // for changes the frame loop can't see (async results)
    // Manual mode parks only this app loop. Browser/UI callbacks remain live.
    test: testMode ? {
      mode: testMode,
      get parked() { return testParked; },
      park() { testParked = true; },
      resume() { clock.reset(); testParked = false; loop.wake(); },
      step(count = 1) {
        if (graphicsFailure) throw graphicsFailure;
        if (!testParked || mp.isGuest) throw new Error('Park a local test page before stepping');
        if (!Number.isSafeInteger(count) || count < 0 || count > 10000) throw new RangeError('steps must be an integer from 0 to 10000');
        if (!readySims.has(sim)) throw new Error('The grid is still building its pipelines: await __app.test.ready() first');
        if (!v2Active()) throw new Error('The new physics is still building its pipelines: await __app.test.ready() first');
        if (!v2Running) { physicsV2.activate(); v2Running = true; }
        for (let i = 0; i < count; i++) nativeHostTick(physicsV2, {
          before: nativeBeforeStep, after: nativeAfterStep,
        });
        if (DAY.running) day.clock += count * LEGACY_STEPS_PER_TICK;   // (the day is tuned in V1 steps)
      },
      // Every pipeline the current settings need is built, ours and three's (B5).
      ready: allReady,
      // true: world-march frames run and read the window's light too, as before one lighting
      // system (worldLit): the A/B of what skipping it saves
      set windowLight(v) { testWindowLight = !!v; pacer.wake(); },
      get windowLight() { return testWindowLight; },
      // A converged snapshot: frames until the view settles, with no physics,
      // input, player or multiplayer updates, then the GPU done with them.
      async render() {
        testParked = true;
        await coreWait;
        if (graphicsFailure) throw graphicsFailure;
        const n = await settleParkedView(pacer, () => tick(performance.now(), true),
          () => fastRasterFrame() ? worldView : null);
        await gpu.fence();
        return n;
      },
      // The view's clocks back to their start (its animation time and the
      // frame counter its noise is keyed on) and the post history dropped:
      // tools/regress.mjs's fixed shot, whatever frames the page ran before.
      resetView() {
        viewTime = 0;
        clockLag = 0;   // (the simulation's clock as the view draws it: the sim's own again)
        gfxUniforms.uFrame.value = 0;
        post.reset();
        pacer.wake();
      },
      // One frame (no convergence), the GPU done with it: the smoke test's
      // shot (docs/webgpu.md I1). capture: resolves to the canvas as that
      // frame presented it ({ width, height, data }: RGBA bytes). volume:
      // false draws the frame without the volume (the smoke test's reference
      // for what the volume adds); __app.view.volumeDrawn says whether it drew.
      // boxMarch: the material view through the box's march of physics' window instead of the
      // world march (gfx/worldView.js): the seamless world's A/B shot on a small map.
      async renderOnce({ capture = false, volume = true, boxMarch = false } = {}) {
        await coreWait;
        if (graphicsFailure) throw graphicsFailure;
        if (boxMarch) {
          const view = viewKeyOf(renderView);
          await vol.viewReady(view, frameDetail);
          if (viewShadows(view)) await vol.shadowReady();
        }
        pacer.wake();
        let shot = null;
        if (capture) captureNext = (p) => { shot = p; };
        testNoVolume = !volume;
        testBoxMarch = boxMarch;
        try {
          tick(performance.now(), true);
        } finally {
          testNoVolume = false;
          testBoxMarch = false;
          captureNext = null;
        }
        await gpu.fence();
        return shot ? await shot : null;
      },
    } : null,
  };
  attachCostView(window.__app);   // __app.prof.cost: per-pixel work counters (docs/profiler.md)
  gpuLoss.settle();
  loop = createFrameLoop(frame);
  loop.start();
  bootReady(launch.save ? openSave(launch.save) : null);   // a save picked on the menu's Saves before the game had loaded
  if (linkShot) shotLink.playShot(window.__app, linkShot, { setPaused });
} catch (err) {
  // A stop of graphics is stopGraphics's to explain, with the first failure,
  // which is the cause: a lost device rejects every pipeline still building,
  // each with its own 'GPU shader failed', and the one the boot awaited can
  // be any of them (gpu.fail keeps the first). The stack-trace page is for a
  // bug in here.
  if (err?.name === 'GraphicsFailure') gpu.fail(err);
  if (!graphicsFailure) {
    const el = document.getElementById('error');
    el.style.display = 'flex';
    el.textContent = String(err.stack || err);
  }
  throw graphicsFailure ?? err;
}

// for the start menu (src/main.js)
export { openMap, currentMap as current, openSave, saveGame };

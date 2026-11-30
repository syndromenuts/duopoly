// The board's two dice, the players' pawns, and the crates and shipping containers, as real objects on it,
// drawn by three.js into a canvas laid over the board. The camera sits where the lamp shader puts the player's eye and looks straight down, so the
// board plane lands exactly on the board on screen; the lights are the shader's lamp and room light,
// worked out the same way (in the board's own color space, not linear), so the dice look lit by the
// same lamp. Throws come from dicephysics.js, and land on the server's numbers by printing the faces
// to suit: see roll().
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/RoundedBoxGeometry.js";
import { RoomEnvironment } from "three/addons/RoomEnvironment.js";
import { SIZE, FACES, LAUNCH, GRAVITY, throwDice } from "./dicephysics.js";

THREE.ColorManagement.enabled = false; // light the board's colors as they are, as the lamp shader does

const PIPS = [[], [4], [0, 8], [0, 4, 8], [0, 2, 6, 8], [0, 2, 4, 6, 8], [0, 2, 3, 5, 6, 8]];
const ORDER = [2, 5, 1, 6, 3, 4]; // the value on each of the box's faces: +x, -x, +y, -y, +z, -z
const REST_Y = SIZE / 2;
const UP = new THREE.Vector3(0, 1, 0);
const AIM = [0.5, 0.48]; // where throws head, about where the 2D dice sat; fixed, so it's the same on every screen

let renderer, scene, camera, canvas, boardEl, ambient, lamp, bounce, catcher, home;
let ready = false, hover = false, hoverAmt = 0, bob = 0, glowLevel = 0, mats = [];
let dimmed = false, dimAmt = 0, lastFrame = 0; // the dice greyed out while they can't be rolled
let run = null; // the throw being played back
let frameReq = 0;
const dice = [];

// Faces, drawn per pixel: a warm ivory with a faint mottle and grain, so it doesn't read as flat CG
// plastic, and pips drilled in as shallow round dimples and filled with dark paint. Each face gets a
// color map and a matching normal map (the dimples' slopes, plus a fine tooth over the whole face).
const TEX = 256, PIP_R = 0.088, PIP_DEPTH = 0.55; // pip radius in face widths; dimple depth in pip radii
function hash(x, y) { const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return h - Math.floor(h); }
function smooth(x, y) { // value noise
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy), b = hash(ix + 1, iy), c = hash(ix, iy + 1), d = hash(ix + 1, iy + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function faceMaps(v) {
  const n = TEX, col = new ImageData(n, n), nrm = new ImageData(n, n);
  const pips = PIPS[v].map((i) => [0.25 + 0.25 * (i % 3), 0.25 + 0.25 * Math.floor(i / 3)]);
  const seed = v * 17.3;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n, w = (y + 0.5) / n, k = (y * n + x) * 4;
      // Surface: a soft mottle, and grain fine enough to only catch the light.
      const mottle = smooth(u * 6 + seed, w * 6) - 0.5, grain = hash(x + seed * 31, y) - 0.5;
      let r = 232 + mottle * 9 + grain * 4, g = 226 + mottle * 8 + grain * 4, b = 210 + mottle * 7 + grain * 4;
      let nx = (hash(x + 1 + seed, y) - hash(x - 1 + seed, y)) * 0.06, ny = (hash(x + seed, y + 1) - hash(x + seed, y - 1)) * 0.06;
      for (const [px, py] of pips) {
        const dx = (u - px) / PIP_R, dy = (w - py) / PIP_R, d2 = dx * dx + dy * dy;
        if (d2 >= 1.15) continue;
        if (d2 < 1) { // in the dimple: a spherical cap's slope, and paint darkest in the middle
          const h = Math.sqrt(1 - d2 * (1 - PIP_DEPTH * PIP_DEPTH)) ;
          nx += dx * PIP_DEPTH / h * 0.9; ny += dy * PIP_DEPTH / h * 0.9;
          const t = Math.sqrt(d2), paint = 18 + t * t * 22 + grain * 6;
          r = paint + 2; g = paint; b = paint - 2;
        } else { // the lip, a hair worn and shadowed
          const t = (Math.sqrt(d2) - 1) / (Math.sqrt(1.15) - 1);
          const dark = 0.82 + 0.18 * t;
          r *= dark; g *= dark; b *= dark;
        }
      }
      col.data[k] = r; col.data[k + 1] = g; col.data[k + 2] = b; col.data[k + 3] = 255;
      const len = Math.sqrt(nx * nx + ny * ny + 1);
      // Tangent space: canvas y runs down the texture, three's v up it.
      nrm.data[k] = 128 + (-nx / len) * 127; nrm.data[k + 1] = 128 + (ny / len) * 127; nrm.data[k + 2] = 128 + (1 / len) * 127; nrm.data[k + 3] = 255;
    }
  }
  const tex = (img) => {
    const c = document.createElement("canvas");
    c.width = c.height = n;
    c.getContext("2d").putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(c);
    t.anisotropy = 4;
    return t;
  };
  return { map: tex(col), normalMap: tex(nrm) };
}

// The glow around a die you can click: a rounded square the die's size, blurred out past its edges.
const HALO = 0x1e7bff, HALO_SPAN = 3.4; // a vivid blue, which neither the ivory dice nor the pale board share; the plane's size in die edges
function haloTexture() {
  const n = 256, c = document.createElement("canvas");
  c.width = c.height = n;
  const g = c.getContext("2d"), core = n / HALO_SPAN, at = (n - core) / 2;
  g.shadowColor = "#fff";
  g.fillStyle = "#fff";
  for (const blur of [6, 6, 14, 14, 30, 50]) { // stacked, so it's solid at the edge and fades slowly
    g.shadowBlur = blur;
    g.beginPath();
    g.roundRect(at, at, core, core, core * 0.18);
    g.fill();
  }
  return new THREE.CanvasTexture(c);
}

function blobTexture() { // the soft dark patch right under a die where the room light can't reach
  const n = 128, c = document.createElement("canvas");
  c.width = c.height = n;
  const g = c.getContext("2d"), grad = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
  grad.addColorStop(0, "rgba(0,0,0,1)");
  grad.addColorStop(0.45, "rgba(0,0,0,.55)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, n, n);
  return new THREE.CanvasTexture(c);
}

// The cube turn that carries the face printed with `from` onto the die's own axis `to`.
function cubeTurn(from, to) {
  const a = new THREE.Vector3(...from), b = new THREE.Vector3(...to), d = a.dot(b);
  if (d > 0.5) return new THREE.Quaternion();
  if (d < -0.5) { // opposite: half a turn about any axis square to both
    const axis = Math.abs(a.y) > 0.5 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    return new THREE.Quaternion().setFromAxisAngle(axis, Math.PI);
  }
  return new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3().crossVectors(a, b).normalize(), Math.PI / 2);
}

export function init(board, { lamp: L, eye: E, home: homeFn }) {
  boardEl = board;
  home = homeFn;
  canvas = document.createElement("canvas");
  canvas.id = "scene3d";
  canvas.setAttribute("aria-hidden", "true");
  renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setClearColor(0x000000, 0);
  board.appendChild(canvas);

  scene = new THREE.Scene();
  // The eye, looking straight down: an off-center frustum puts the board's corners on the canvas's corners.
  camera = new THREE.PerspectiveCamera();
  camera.position.set(E[0], E[2], E[1]);
  camera.up.set(0, 0, -1);
  camera.lookAt(E[0], 0, E[1]);
  const near = 0.3, far = E[2] + 1, k = near / E[2];
  camera.projectionMatrix.makePerspective(-E[0] * k, (1 - E[0]) * k, E[1] * k, (E[1] - 1) * k, near, far);
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();

  // three's diffuse is albedo / π per unit of light, so the shader's levels are scaled by π.
  ambient = new THREE.AmbientLight(0xffffff, Math.PI);
  scene.add(ambient);
  lamp = new THREE.SpotLight(0xffffff, 0, 0, 1.15, 0, 2);
  lamp.position.set(L[0], L[2], L[1]);
  lamp.target.position.set(L[0], 0, L[1]);
  lamp.userData.full = 0.72 * L[2] * L[2] * Math.PI; // 0.72 of white right under it, as on the board
  lamp.castShadow = true;
  lamp.shadow.mapSize.set(2048, 2048);
  lamp.shadow.focus = 0.75; // the shadow map reaches the board's edges, for the pawns and buildings standing there
  lamp.shadow.camera.near = 0.3;
  lamp.shadow.camera.far = 1.5;
  lamp.shadow.bias = -0.0004;
  lamp.shadow.normalBias = 0.002;
  scene.add(lamp, lamp.target);
  // The lit board throws some of the lamp back up onto the dice's sides.
  bounce = new THREE.HemisphereLight(0x000000, 0xdfe4d6, 0);
  scene.add(bounce);

  catcher = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0 }));
  catcher.rotation.x = -Math.PI / 2;
  catcher.position.set(0.5, 0, 0.5);
  catcher.receiveShadow = true;
  scene.add(catcher);

  const geo = new RoundedBoxGeometry(SIZE, SIZE, SIZE, 4, SIZE * 0.16);
  // A dim room around the table, for the soft reflections that make the rounded edges read as solid.
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  mats = ORDER.map((v) => {
    const { map, normalMap } = faceMaps(v);
    return new THREE.MeshStandardMaterial({
      // Matte, like worn resin dice: a glossier finish catches three's point lamp as a hard sheen.
      map, normalMap, normalScale: new THREE.Vector2(0.6, 0.6), roughness: 0.72, metalness: 0,
    });
  });
  const blobTex = blobTexture(), haloTex = haloTexture();
  for (let i = 0; i < 2; i++) {
    const group = new THREE.Group(), mesh = new THREE.Mesh(geo, mats);
    mesh.castShadow = mesh.receiveShadow = true;
    group.add(mesh);
    const blob = new THREE.Mesh(new THREE.PlaneGeometry(SIZE * 1.7, SIZE * 1.7), new THREE.MeshBasicMaterial({ map: blobTex, color: 0, transparent: true, depthWrite: false, opacity: 0.35 }));
    blob.rotation.x = -Math.PI / 2;
    blob.renderOrder = -1;
    const halo = new THREE.Group(), glow = new THREE.Mesh(new THREE.PlaneGeometry(SIZE * HALO_SPAN, SIZE * HALO_SPAN), new THREE.MeshBasicMaterial({ map: haloTex, color: HALO, transparent: true, depthWrite: false, opacity: 0 }));
    glow.rotation.x = -Math.PI / 2;
    glow.renderOrder = -1;
    halo.add(glow);
    halo.visible = false;
    scene.add(group, blob, halo);
    dice.push({ group, mesh, blob, halo, value: 0, placed: false });
  }
  blobMap = blobTex;
  pawnGeo = pawnGeometry();
  makeBuildings();
  setLamp(0);
  resize();
}

function homeSpots() {
  const h = home?.() || [[0.46, 0.5], [0.54, 0.5]];
  return h.map(([x, z]) => new THREE.Vector3(x, REST_Y, z));
}

// Lays a die flat showing `v`, turned at some angle that depends only on where it is.
function lay(d, v, pos) {
  if (pos) d.group.position.copy(pos);
  d.group.position.y = REST_Y;
  const yaw = ((d.group.position.x * 7919 + d.group.position.z * 104729) % 1) * Math.PI - Math.PI / 2;
  d.group.quaternion.setFromAxisAngle(UP, yaw * 0.35);
  d.mesh.quaternion.copy(cubeTurn(FACES[v], [0, 1, 0]));
  d.value = v;
  d.placed = true;
}

// Shows a result without throwing: for the first state, reduced motion, and catching up.
export function show(values) {
  if (run) return;
  const spots = homeSpots();
  values.forEach((v, i) => {
    const d = dice[i];
    d.group.visible = !!v;
    if (!v) return;
    if (!d.placed) lay(d, v, spots[i]);
    else if (d.value !== v) lay(d, v);
  });
  draw();
}

// Puts the dice back where they start, as they show now.
export function reset() {
  run = null;
  const spots = homeSpots();
  dice.forEach((d, i) => { if (d.value) lay(d, d.value, spots[i]); else d.placed = false; });
  draw();
}

// Where the dice lie, [x, z] in board widths each, sent with a roll so every client throws from there.
export function spots() {
  if (!dice.every((d) => d.placed)) return null;
  return dice.map((d) => [d.group.position.x, d.group.position.z].map((v) => Math.round(Math.min(Math.max(v, 0), 1) * 1e4) / 1e4));
}

// Throws both dice from `from` (the roller's spots(), as the server passed them on; else from where
// they lie here) so they come to rest showing `values`. The same seed and `from` give the same throw
// on every client: nothing here that depends on this screen's layout feeds the physics. A die lying
// somewhere else on this screen (say, after a reload) slides into the throw over the launch. The physics runs once, to the end, before anything moves; then each
// die's faces are printed so that the face which ended up on top carries its number. That reprint
// happens out of sight: over the launch, each die turns from how it lay into the throw's starting
// turn, already wearing its new faces. Returns how long until the dice rest, in ms.
export function roll(values, seed, from) {
  const spots = homeSpots();
  dice.forEach((d, i) => { if (!d.placed) lay(d, values[i] || 1, spots[i]); d.group.visible = true; });
  lastFrame = 0;
  if (run) settle(); // a throw still going lands where it was headed first
  const here = dice.map((d) => d.group.position.toArray());
  const starts = from ? from.map(([x, z]) => [x, REST_Y, z]) : here;
  const sim = throwDice(starts, AIM, seed);
  run = {
    t0: performance.now(), sim, values,
    slide: here.map((p, i) => p.map((c, k) => c - starts[i][k])), // this screen's spot less the throw's
    from: dice.map((d) => d.group.quaternion.clone().multiply(d.mesh.quaternion)), // how each lies now, as seen
    print: dice.map((d, i) => cubeTurn(FACES[values[i]], sim.ups[i])),
  };
  // The launch turn: from how it lies to how the throw starts, the long way round if that keeps its spin.
  run.turns = dice.map((d, i) => {
    const to = new THREE.Quaternion(...sim.launch[i].q).multiply(run.print[i]);
    const delta = to.clone().multiply(run.from[i].clone().invert());
    if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
    const angle = 2 * Math.acos(Math.min(delta.w, 1));
    const s = Math.sin(angle / 2), axis = s > 1e-6 ? new THREE.Vector3(delta.x / s, delta.y / s, delta.z / s) : UP.clone();
    const spin = Math.hypot(...sim.launch[i].w) * LAUNCH;
    return { axis, angle: angle + 2 * Math.PI * Math.max(0, Math.round((spin - angle) / (2 * Math.PI))) };
  });
  loop();
  return (LAUNCH + (sim.frames.length - 1) * sim.dt) * 1000;
}

function settle() {
  const last = run.sim.frames.at(-1);
  dice.forEach((d, i) => {
    d.group.position.set(...last[i].p);
    d.group.quaternion.set(...last[i].q);
    d.mesh.quaternion.copy(run.print[i]);
    d.value = run.values[i];
  });
  run = null;
}

// Moves the dice to where the throw has them at `t` seconds in.
function play(t) {
  const { sim } = run;
  if (t < LAUNCH) {
    const s = t / LAUNCH;
    dice.forEach((d, i) => {
      const L = sim.launch[i];
      const off = 1 - s * s * (3 - 2 * s), [ox, oy, oz] = run.slide[i].map((c) => c * off);
      d.group.position.set(L.start[0] + L.v[0] * t + ox, L.start[1] + L.v[1] * t - 0.5 * GRAVITY * t * t + oy, L.start[2] + L.v[2] * t + oz);
      const turn = new THREE.Quaternion().setFromAxisAngle(run.turns[i].axis, run.turns[i].angle * s);
      d.group.quaternion.copy(turn.multiply(run.from[i])).multiply(run.print[i].clone().invert());
      d.mesh.quaternion.copy(run.print[i]);
    });
    return;
  }
  const f = (t - LAUNCH) / sim.dt, k = Math.floor(f);
  if (k >= sim.frames.length - 1) return settle();
  const a = sim.frames[k], b = sim.frames[k + 1], u = f - k;
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion();
  dice.forEach((d, i) => {
    d.group.position.fromArray(a[i].p).lerp(new THREE.Vector3(...b[i].p), u);
    d.group.quaternion.copy(qa.set(...a[i].q).slerp(qb.set(...b[i].q), u));
    d.mesh.quaternion.copy(run.print[i]);
  });
}

function loop() {
  if (frameReq) return;
  frameReq = requestAnimationFrame(frame);
}

function frame(now) {
  frameReq = 0;
  let more = false;
  const dt = lastFrame ? Math.min(now - lastFrame, 100) : 16;
  lastFrame = now;
  // Greyed out and see-through while they can't be rolled, fading over 0.3s.
  const dimTo = dimmed ? 1 : 0;
  if (dimAmt !== dimTo) {
    dimAmt = Math.abs(dimTo - dimAmt) < dt / 300 ? dimTo : dimAmt + Math.sign(dimTo - dimAmt) * (dt / 300);
    more = true;
  }
  if (run) { play((now - run.t0) / 1000); more = !!run; }
  const lift = ready && hover && !run ? 1 : 0;
  if (Math.abs(hoverAmt - lift) > 0.001) { hoverAmt += (lift - hoverAmt) * 0.16; more = true; } else hoverAmt = lift;
  bob = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : Math.sin((now / 1600) * 2 * Math.PI);
  const pulse = matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 0.5 - 0.5 * Math.cos((now / 1400) * 2 * Math.PI); // the 2D dice's 1.4s pulse
  glowLevel = ready && !run ? 0.7 + 0.3 * Math.max(pulse, hoverAmt) : 0; // steady and full while hovered
  if (ready) more = true;
  draw();
  if (more) loop();
  else lastFrame = 0;
}

function draw() {
  if (!renderer || !canvas.clientWidth) return;
  for (const m of mats) {
    const see = dimAmt > 0;
    if (m.transparent !== see) { m.transparent = see; m.needsUpdate = true; }
    m.opacity = 1 - 0.55 * dimAmt;
    m.color.setScalar(1 - 0.3 * dimAmt);
  }
  for (const d of dice) {
    // Hovered, a die you can roll rises off the board and floats, bobbing gently. Seen from straight
    // above with the lamp nearly overhead, height alone hardly shows, so it also grows a touch (as
    // something coming toward you does), and its contact shadow stays behind on the board, spreading
    // and fading. The lift is straight up in the world, whichever way the die lies.
    const up = run ? 0 : hoverAmt * SIZE * (0.55 + 0.06 * bob);
    _lift.set(0, up, 0).applyQuaternion(_q.copy(d.group.quaternion).invert());
    d.mesh.position.copy(_lift);
    d.mesh.scale.setScalar(1 + (run ? 0 : hoverAmt * 0.1));
    const y = d.group.position.y + up;
    d.blob.position.set(d.group.position.x, 0.0004, d.group.position.z);
    d.blob.visible = d.group.visible;
    d.blob.scale.setScalar(1 + (y - REST_Y) / SIZE);
    d.blob.material.opacity = 0.32 * Math.max(0, 1 - (y - REST_Y) / (SIZE * 1.2)) * (1 - 0.55 * dimAmt);
    d.halo.visible = d.group.visible && glowLevel > 0;
    if (d.halo.visible) {
      d.halo.position.set(d.group.position.x, 0.0006, d.group.position.z);
      d.halo.rotation.y = yaw(d);
      d.halo.children[0].material.opacity = glowLevel;
    }
  }
  renderer.render(scene, camera);
}

// How far a lying die is turned about the vertical, from whichever of its edges lies flat.
const _q = new THREE.Quaternion(), _lift = new THREE.Vector3();
function yaw(d) {
  _q.copy(d.group.quaternion).multiply(d.mesh.quaternion);
  let best = null;
  for (const axis of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    const v = new THREE.Vector3(...axis).applyQuaternion(_q);
    if (!best || Math.abs(v.y) < Math.abs(best.y)) best = v;
  }
  return Math.atan2(-best.z, best.x);
}

// The lamp's brightness, 0 (off: the board is drawn unlit, so the dice are too) to 1 (on).
export function setLamp(level) {
  const warm = new THREE.Color(1, 0.95, 0.88).multiplyScalar(0.15);
  ambient.color.setRGB(1, 1, 1).lerp(warm, level);
  lamp.intensity = lamp.userData.full * level;
  bounce.intensity = 0.6 * Math.PI * level;
  scene.environmentIntensity = 0.12 * level;
  catcher.material.opacity = 0.62 * level;
  draw();
}

export function setReady(on) {
  if (ready === on) return;
  ready = on;
  if (!on) hover = false;
  loop();
}

export function setHover(on) {
  if (hover === on) return;
  hover = on;
  loop();
}

export function setState(state) {
  if (dimmed === !!state) return;
  dimmed = !!state;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) dimAmt = dimmed ? 1 : 0;
  loop();
}

export function resize() {
  const w = boardEl.offsetWidth;
  if (!w) return;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(w, w, false);
  draw();
}

// Whether a die is under a point on the screen.
const ray = new THREE.Raycaster();
export function hit(x, y) {
  const r = canvas.getBoundingClientRect();
  if (!r.width) return false;
  ray.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), camera);
  return ray.intersectObjects(dice.filter((d) => d.group.visible).map((d) => d.mesh), false).length > 0;
}

// ------------------------------------------------------------------ pawns

// The players' pieces: a plain turned pawn, a ball on a tapering base, in lacquered wood of the
// player's colour. They stand in the same scene as the dice, so the same lamp lights them, glints off
// them and throws their shadows across the squares. Where each stands is up to the page.
const PAWN_R = 0.0118, HEAD_R = 0.0063, HEAD_Y = 0.0252; // base radius, head radius and height, in board widths
let pawnGeo = null, blobMap = null;
const pawns = new Map();

function pawnGeometry() {
  // The base: a rounded foot, then sides curving in to a slim neck under the head.
  const pts = [[0, 0], [PAWN_R * 0.93, 0], [PAWN_R, PAWN_R * 0.07], [PAWN_R * 0.99, PAWN_R * 0.2], [PAWN_R * 0.93, PAWN_R * 0.3]];
  const neckR = PAWN_R * 0.3, neckY = HEAD_Y - HEAD_R * 0.75, y0 = PAWN_R * 0.3;
  for (let i = 1; i <= 12; i++) {
    const t = i / 12; // concave, so it flares out at the foot and runs up nearly straight
    pts.push([neckR + (PAWN_R * 0.93 - neckR) * (1 - t) ** 2.2, y0 + (neckY - y0) * t]);
  }
  pts.push([0, neckY]);
  const base = new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), 48);
  const head = new THREE.SphereGeometry(HEAD_R, 40, 24);
  head.translate(0, HEAD_Y, 0);
  return { base, head };
}

function makePawn() {
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.24, metalness: 0 }); // a glossy lacquer, so the lamp glints off the head
  const group = new THREE.Group();
  for (const g of [pawnGeo.base, pawnGeo.head]) {
    const m = new THREE.Mesh(g, mat);
    m.castShadow = m.receiveShadow = true;
    group.add(m);
  }
  const blob = new THREE.Mesh(new THREE.PlaneGeometry(PAWN_R * 3.2, PAWN_R * 3.2), new THREE.MeshBasicMaterial({ map: blobMap, color: 0, transparent: true, depthWrite: false }));
  blob.rotation.x = -Math.PI / 2;
  blob.renderOrder = -1;
  scene.add(group, blob);
  return { group, blob, mat, color: "" };
}

// Stands the pawns where the list says, each {key, color, x, z, y?, scale?}: x and z across and down
// the board, y above it, all in board widths. Pawns left off the list are taken away.
export function setPawns(list) {
  if (!renderer) return;
  const seen = new Set();
  for (const p of list) {
    seen.add(p.key);
    let pawn = pawns.get(p.key);
    if (!pawn) pawns.set(p.key, (pawn = makePawn()));
    if (pawn.color !== p.color) pawn.mat.color.set((pawn.color = p.color) || "#888");
    const y = p.y || 0, s = p.scale || 1;
    pawn.group.position.set(p.x, y, p.z);
    pawn.group.scale.setScalar(s);
    // The soft dark patch at its foot spreads and fades as it leaves the board.
    pawn.blob.position.set(p.x, 0.0003, p.z);
    pawn.blob.scale.setScalar(s * (1 + y / (PAWN_R * 2)));
    pawn.blob.material.opacity = 0.4 * Math.max(0, 1 - y / (PAWN_R * 3));
  }
  for (const [key, pawn] of pawns) {
    if (seen.has(key)) continue;
    scene.remove(pawn.group, pawn.blob);
    pawn.mat.dispose();
    pawn.blob.geometry.dispose();
    pawn.blob.material.dispose();
    pawns.delete(key);
  }
  draw();
}

// ------------------------------------------------------------------ crates and shipping containers

// Both are built from plain boxes, in the colours of their 2D pictures, and each kind is drawn in one go
// (instanced). They're one size all round the board, small enough for four crates to fit any square's strip.
const CRATE = 0.016, CRATE_GAP = 0.0024; // a crate's edge, and the gap between crates, in board widths
const BOX = [0.041, 0.0172, 0.0165]; // a container's length, height and width
const MAX_CRATES = 32, MAX_CONTAINERS = 12; // all the bank has (game.py)
let crates = null, containers = null, patches = null, builtKey = "";

// One geometry from many boxes, each {size, at, color, turn?}, with `turn` a matrix applied after placing it.
function boxes(parts) {
  const pos = [], nrm = [], col = [], c = new THREE.Color();
  for (const { size, at, color, turn } of parts) {
    const g = new THREE.BoxGeometry(...size).toNonIndexed();
    g.translate(...at);
    if (turn) g.applyMatrix4(turn);
    c.set(color);
    for (const v of g.attributes.position.array) pos.push(v);
    for (const v of g.attributes.normal.array) nrm.push(v);
    for (let i = 0; i < g.attributes.position.count; i++) col.push(c.r, c.g, c.b);
    g.dispose();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  return geo;
}

// The twelve beams, `t` thick, along the edges of a box centred on the origin.
function frameBeams(size, t, color) {
  const parts = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const a of [-1, 1]) {
      for (const b of [-1, 1]) {
        const s = [t, t, t], at = [0, 0, 0], u = (axis + 1) % 3, v = (axis + 2) % 3;
        s[axis] = size[axis];
        at[u] = (a * (size[u] - t)) / 2;
        at[v] = (b * (size[v] - t)) / 2;
        parts.push({ size: s, at, color });
      }
    }
  }
  return parts;
}

// A wooden crate, 1 across: a stout frame, with planks set back inside it and a brace corner to corner on
// every side but the bottom.
function crateGeometry() {
  const WOOD = ["#d79a55", "#cb8d49", "#dfa561", "#d29450"], DARK = "#7a4a1e";
  const parts = [{ size: [0.84, 0.84, 0.84], at: [0, 0, 0], color: "#4a2b10" }, ...frameBeams([1, 1, 1], 0.14, DARK)]; // the core shows as the gaps between planks
  const half = Math.PI / 2;
  for (const [x, z] of [[0, 0], [half, 0], [-half, 0], [0, half], [0, -half]]) { // top, then the four sides
    const turn = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(x, 0, z));
    WOOD.forEach((color, i) => parts.push({ size: [0.16, 0.05, 0.8], at: [(i - 1.5) * 0.185, 0.425, 0], color, turn }));
    parts.push({ size: [0.14, 0.06, 1], at: [0, 0.455, 0], color: DARK, turn: turn.clone().multiply(new THREE.Matrix4().makeRotationY(-Math.PI / 4)) });
  }
  return boxes(parts);
}

// A shipping container: ribbed steel between rails, a pale block at each corner to lift it by, and
// doors with their locking rods at one end.
function containerGeometry() {
  const [l, h, w] = BOX, t = h * 0.08, STEEL = "#2a9aa8", GROOVE = "#12525b", PALE = "#e3e8ec";
  const parts = [{ size: [l - 2 * t, h - 2 * t, w - 2 * t], at: [0, 0, 0], color: GROOVE }, ...frameBeams(BOX, t, STEEL)];
  const n = 10, pitch = (l - 2 * t) / n, rib = t * 0.7, out = (full) => (full - 2 * t + rib) / 2; // ribs stand out from the core, just shy of the rails
  for (let i = 0; i < n; i++) {
    const x = (i - (n - 1) / 2) * pitch;
    parts.push({ size: [pitch * 0.62, rib, w - 2 * t], at: [x, out(h), 0], color: STEEL });
    for (const s of [-1, 1]) parts.push({ size: [pitch * 0.62, h - 2 * t, rib], at: [x, 0, s * out(w)], color: STEEL });
  }
  for (const s of [-1, 1]) {
    parts.push({ size: [rib, h - 2 * t, (w - 2 * t) * 0.47], at: [-out(l), 0, s * (w - 2 * t) * 0.25], color: STEEL }); // the doors
    parts.push({ size: [rib, h - 2 * t, t * 0.7], at: [-out(l) - rib / 2, 0, s * w * 0.2], color: PALE });
    parts.push({ size: [rib, h - 2 * t, (w - 2 * t) * 0.28], at: [out(l), 0, s * (w - 2 * t) * 0.3], color: STEEL });
  }
  const block = h * 0.19, proud = h * 0.015;
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
    parts.push({ size: [block, block, block], color: PALE,
      at: [x * ((l - block) / 2 + proud), y * ((h - block) / 2) + (y > 0 ? proud : 0), z * ((w - block) / 2 + proud)] });
  }
  return boxes(parts);
}

function makeBuildings() {
  const solid = (geo, roughness, max) => {
    const m = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness, metalness: 0 }), max);
    m.castShadow = m.receiveShadow = true;
    return m;
  };
  crates = solid(crateGeometry(), 0.85, MAX_CRATES);
  containers = solid(containerGeometry(), 0.5, MAX_CONTAINERS); // painted steel, a little shinier than the wood
  // The same soft dark patch the dice and pawns have where they meet the board.
  const flat = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  patches = new THREE.InstancedMesh(flat, new THREE.MeshBasicMaterial({ map: blobMap, color: 0, transparent: true, depthWrite: false, opacity: 0.4 }), MAX_CRATES + MAX_CONTAINERS);
  patches.renderOrder = -1;
  for (const m of [crates, containers, patches]) {
    m.count = 0;
    m.frustumCulled = false; // they're spread all round the board, so some are always in view
    scene.add(m);
  }
}

// Puts the buildings on the board: each street's {pos, x, z, n}, with n 1-4 crates or 5 for a container,
// in a row centred on x and z (across and down the board, in board widths).
export function setBuildings(list) {
  if (!renderer) return;
  const key = JSON.stringify(list);
  if (key === builtKey) return;
  builtKey = key;
  crates.count = containers.count = patches.count = 0;
  const at = new THREE.Vector3(), turn = new THREE.Quaternion(), size = new THREE.Vector3(), m = new THREE.Matrix4();
  const add = (mesh, x, z, [l, h, w], scale, yaw) => {
    if (mesh.count >= mesh.instanceMatrix.count) return;
    // Seen from the eye, a piece leans away across the board. Standing it a touch nearer centres its
    // middle, rather than its foot, on its place, so it stays in the strip and off the board's edge.
    const k = h / 2 / camera.position.y;
    x += (camera.position.x - x) * k;
    z += (camera.position.z - z) * k;
    turn.setFromAxisAngle(UP, yaw);
    mesh.setMatrixAt(mesh.count++, m.compose(at.set(x, h / 2, z), turn, size.setScalar(scale)));
    patches.setMatrixAt(patches.count++, m.compose(at.set(x, 0.0003, z), turn, size.set(l * 1.5, 1, w * 1.5)));
  };
  for (const { pos, x, z, n } of list) {
    // Each is set down a little crooked, always the same way for its place, as if by hand.
    if (n === 5) add(containers, x, z, BOX, 1, (hash(pos, 9) - 0.5) * 0.05);
    else for (let i = 0; i < n; i++) add(crates, x + (i - (n - 1) / 2) * (CRATE + CRATE_GAP), z, [CRATE, CRATE, CRATE], CRATE, (hash(pos, i) - 0.5) * 0.14);
  }
  for (const mesh of [crates, containers, patches]) mesh.instanceMatrix.needsUpdate = true;
  draw();
}

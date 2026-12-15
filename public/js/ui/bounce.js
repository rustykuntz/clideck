// Working indicator — three balls fall under gravity, bounce off a floor, knock into each other, roll out the
// right edge and re-enter from the left. The "the agent is thinking" signal v1 was recognised for (look, colours
// and radii are v1's, termix terminals.js:85-86); the physics underneath is rebuilt to behave like real balls:
//   • Every arc fits the box. Launch speed is derived from the headroom above the floor (v = √2gh), so a ball
//     never sails out of the 14px canvas and vanishes (v1's fixed launch speeds cleared the top half the time).
//   • Time-exact. Physics runs in seconds with ≤ 1/240 s substeps, so arcs are true parabolas at any refresh rate
//     and timer jitter cannot change them (v1 took 2.5-frame Euler steps that clipped every floor contact).
//   • Real contacts. Balls bounce on their BOTTOM edge (one shared floor), collide only while approaching, are
//     pushed apart so they never overlap or stick, and trade momentum by mass (a big ball shoves a small one).
//     Tiny bounces settle into a roll instead of buzzing.
//   • Re-entry is off-screen. A recycled ball enters from just past the left edge, rising off the floor, instead
//     of popping into view. The world tilts ~1° downhill to the right, so a ball knocked backwards rolls back
//     instead of idling at an edge; every ball gains speed equally, so they never converge and travel glued.
//
// Rendering: ONE shared requestAnimationFrame loop drives every mounted instance (N working sessions = 1 loop),
// redraws at most ~60 times a second (a 120Hz display paints every other vsync — evenly spaced, unlike a timer),
// runs only while an animated instance is mounted, and pauses with the tab. Colours re-derive on a theme flip.
// prefers-reduced-motion renders the balls at rest instead of animating.
import { onTheme, resolvedTheme } from "../theme.js";

const DARK_BALLS = ["#00e5ff", "#5df0d6", "#9b8cff"];    // v1 terminals.js:85-86 — verbatim
const LIGHT_BALLS = ["#0891b2", "#059669", "#7c3aed"];
const RADII = [4.5, 4, 3.5];
const MASS = RADII.map((r) => r * r);                     // discs: mass ∝ area

// World → canvas: v1's SVG viewBox "5 18 90 28" into a 30x14 box under xMidYMid meet = uniform 1/3 scale with
// the spare vertical room split evenly. So the canvas shows world x 5..95 and y 11..53.
const BOX_W = 30, BOX_H = 14, VB_X = 5, VB_Y = 18, VB_W = 90, VB_H = 28;
const SCALE = Math.min(BOX_W / VB_W, BOX_H / VB_H);
const OFFSET_Y = (BOX_H - VB_H * SCALE) / 2;
const VIS_L = VB_X, VIS_R = VB_X + VB_W, VIS_TOP = VB_Y - OFFSET_Y / SCALE;

// Physics, in world units and seconds (v1's per-60Hz-frame constants converted: g 0.18 → 648, vx 0.6–1.3 → 36–78;
// launch vx is a little lower here because the slope adds speed along the way — same average crossing time).
const FLOOR = 44;              // where ball BOTTOMS rest: canvas y 11px, v1's resting line
const CLEARANCE = 1;           // keep every apex this far below the canvas top
const GRAVITY = 648;
const E_FLOOR = 0.78;          // rubber-ball bounce
const E_BALL = 0.9;            // ball-on-ball
const REST_VY = 20;            // a bounce slower than this (≈0.1px tall) settles into a roll
const SLOPE = 12;              // the world tilts gently downhill to the right (horizontal gravity, ~1°)
const VX_MIN = 32, VX_MAX = 70;
const LAUNCH = [0.5, 0.95];    // launch apex as a share of the headroom
const MAX_STEP = 1 / 240;      // physics substep ceiling (s)
const MAX_GAP = 1 / 20;        // a longer frame gap (jank, a resumed tab) is clamped, not fast-forwarded
const MIN_FRAME_MS = 10;       // redraw at most ~60Hz: 120Hz/144Hz displays skip alternate vsyncs

const insts = new Set();       // every mounted instance (animated or at-rest)
let raf = 0, lastFrame = 0;

const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const colors = () => (resolvedTheme() === "light" ? LIGHT_BALLS : DARK_BALLS);
const restY = (r) => FLOOR - r;
const topY = (r) => VIS_TOP + CLEARANCE + r;                     // highest centre that is still fully in view
const headroom = (r) => restY(r) - topY(r);                     // tallest bounce that stays fully in view
function reducedMotion() {
  try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
}

// A ball somewhere along a fresh bounce: apex `h` above the floor, currently `rise` up, going up or down.
function launch(b, rise = 0, up = true) {
  const h = headroom(b.r) * rand(LAUNCH[0], LAUNCH[1]);
  rise = Math.min(rise, h);
  b.y = restY(b.r) - rise;
  b.vy = (up ? -1 : 1) * Math.sqrt(2 * GRAVITY * (h - rise));
  b.vx = rand(VX_MIN, VX_MAX);
}

// Mount: spread across the box, each at a random point of its own bounce, so motion reads from the first frame.
function spawnAll() {
  let x = 10;
  return RADII.map((r, i) => {
    const b = { x: (x += i ? rand(18, 26) : 0), y: 0, vx: 0, vy: 0, r, m: MASS[i] };
    launch(b, rand(0, headroom(r)), Math.random() < 0.5);
    return b;
  });
}

// Recycle: re-enter from just past the left edge, rising off the floor, never on top of a ball already waiting there.
function reenter(b, balls) {
  b.x = VIS_L - b.r - 0.5;
  for (const o of balls) if (o !== b && Math.abs(o.x - b.x) < o.r + b.r) b.x = Math.min(b.x, o.x - o.r - b.r - 0.5);
  launch(b);
}

// Mount the animation into `host` (its contents are replaced). Returns a stop() that unmounts it and
// releases the frame — ALWAYS call it when the session stops working, or the instance keeps ticking.
export function startBounce(host) {
  if (!host) return () => {};
  const cv = document.createElement("canvas");
  cv.setAttribute("aria-hidden", "true");      // decorative — the row/chip text carries the meaning
  cv.style.width = BOX_W + "px";
  cv.style.height = BOX_H + "px";
  cv.style.opacity = "0.75";
  // Backing store is sized ONCE. Resizing a canvas resets its context and dirties layout, so never touch
  // width/height per frame — that is the whole point of this renderer.
  const dpr = Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));
  cv.width = Math.round(BOX_W * dpr);
  cv.height = Math.round(BOX_H * dpr);
  const ctx = cv.getContext && cv.getContext("2d");
  if (ctx && ctx.setTransform) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const still = reducedMotion();
  const balls = still
    ? RADII.map((r, i) => ({ x: 14 + i * 22, y: restY(r), vx: 0, vy: 0, r, m: MASS[i] }))   // at rest, evenly spread
    : spawnAll();
  host.replaceChildren(cv);
  const inst = { balls, ctx, still };
  insts.add(inst);
  draw(inst);
  if (!still) startTicker();
  return () => {
    insts.delete(inst);
    host.replaceChildren();
    if (!hasMotion()) stopTicker();
  };
}

const hasMotion = () => { for (const i of insts) if (!i.still) return true; return false; };

function startTicker() { if (!raf) { lastFrame = 0; raf = requestAnimationFrame(frame); } }
function stopTicker() { if (raf) { cancelAnimationFrame(raf); raf = 0; } }

function frame(now) {
  raf = 0;
  if (typeof now !== "number") now = performance.now();
  if (!lastFrame) lastFrame = now;
  const gap = now - lastFrame;
  if (gap >= MIN_FRAME_MS || gap === 0) {
    const dt = Math.min(gap / 1000, MAX_GAP);
    lastFrame = now;
    for (const inst of insts) if (!inst.still) { advance(inst.balls, dt); draw(inst); }
  }
  if (hasMotion()) raf = requestAnimationFrame(frame);
}

// Integrate `dt` seconds in equal substeps no longer than MAX_STEP, so the state lands exactly on frame time.
function advance(balls, dt) {
  const n = Math.ceil(dt / MAX_STEP);
  for (let k = 0; k < n; k++) substep(balls, dt / n);
}

function substep(balls, h) {
  for (const b of balls) {             // semi-implicit Euler: exact enough at 1/240 s
    b.vy += GRAVITY * h;
    b.vx += SLOPE * h;
    b.x += b.vx * h;
    b.y += b.vy * h;
  }
  for (let i = 0; i < balls.length; i++) {
    for (let j = i + 1; j < balls.length; j++) collide(balls[i], balls[j]);
  }
  for (const b of balls) {
    const rest = restY(b.r);
    if (b.y >= rest) {                 // floor contact on the ball's bottom edge
      b.y = rest;
      if (b.vy > 0) b.vy = b.vy * E_FLOOR > REST_VY ? -b.vy * E_FLOOR : 0;
    }
    // A collision may not kick a ball out of view: cap the upward speed at what peaks exactly at the top
    // clearance (the hit was a little less elastic for that ball — invisible, unlike a clipped ball).
    if (b.vy < 0) b.vy = Math.max(b.vy, -Math.sqrt(2 * GRAVITY * Math.max(0, b.y - topY(b.r))));
    // Recycle once fully out of view on the side it is heading to (a collision can send a ball back left).
    if (b.x - b.r > VIS_R || (b.x + b.r < VIS_L && b.vx < 0)) reenter(b, balls);
  }
}

function collide(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const d = Math.hypot(dx, dy), min = a.r + b.r;
  if (d >= min || d === 0) return;     // d===0 guards a divide-by-zero that would NaN the balls away for good
  const nx = dx / d, ny = dy / d, wa = 1 / a.m, wb = 1 / b.m, w = wa + wb;
  const push = (min - d) / w;          // separate by the overlap, lighter ball moves more — never interpenetrate
  a.x -= nx * push * wa; a.y -= ny * push * wa;
  b.x += nx * push * wb; b.y += ny * push * wb;
  const vn = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
  if (vn >= 0) return;                 // already separating: an impulse now would glue them together
  const j = -(1 + E_BALL) * vn / w;
  a.vx -= j * nx * wa; a.vy -= j * ny * wa;
  b.vx += j * nx * wb; b.vy += j * ny * wb;
}

// Canvas render. A 2d draw does NOT invalidate layout (the SVG cx/cy writes this replaced forced ~120 layouts/s).
function draw({ balls, ctx }) {
  if (!ctx) return;
  ctx.clearRect(0, 0, BOX_W, BOX_H);
  const paint = colors();
  for (let i = 0; i < balls.length; i++) {
    const b = balls[i];
    ctx.fillStyle = paint[i];
    ctx.beginPath();
    ctx.arc((b.x - VB_X) * SCALE, (b.y - VB_Y) * SCALE + OFFSET_Y, b.r * SCALE, 0, Math.PI * 2);
    ctx.fill();
  }
}

// A light/dark flip re-paints every mounted instance in place (no restart — the balls keep their momentum).
// draw() reads the colours each frame, so an animating instance recolours itself; an at-rest one (reduced
// motion) is never redrawn by the ticker, so redraw it here explicitly.
onTheme(() => { for (const inst of insts) draw(inst); });

// Test seam: how many instances are mounted / whether the shared loop is running.
export function bounceStats() { return { mounted: insts.size, ticking: raf !== 0 }; }

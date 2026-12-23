// Renders every preset through the DSP under Node and checks the output is sane:
// finite samples, no hard clipping, plausible loudness at idle and full throttle, the
// firing order showing up in the spectrum, and the drivetrain reaching the limiter.
// Usage: node tests/dsp-check.mjs [wavOutDir] [--jobs N]   (writes WAVs only when a dir is given)
// Every preset and every named check is a job of its own, shared out over N worker threads
// (default: a quarter of the cores, at most 10); the report comes out in the same order.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { availableParallelism } from "node:os";
import { renderScenario, encodeWav } from "../render.js";
import { settingsFromPreset, layoutInfo, firingHz, buildConfig } from "../engine-config.js";
import { IntakeManifold } from "../intake-manifold.js";
import { CompressorSurge } from "../compressor-surge.js";
import { FlyBy } from "../flyby.js";

const here = new URL("..", import.meta.url);
const data = JSON.parse(readFileSync(new URL("engine-data.json", here), "utf8"));
const args = isMainThread ? process.argv.slice(2) : [];
const jobsAt = args.indexOf("--jobs");
const nJobs = jobsAt >= 0 ? Math.max(1, +args.splice(jobsAt, 2)[1] || 1) : Math.max(1, Math.min(10, availableParallelism() >> 2));
const outDir = isMainThread ? args[0] : workerData.outDir;
if (isMainThread && outDir) mkdirSync(outDir, { recursive: true });
const SR = 48000;
let failures = 0, lines = [];
const say = (...a) => lines.push(a.join(" "));
const fail = (msg) => { failures++; say("  FAIL " + msg); };

const rms = (a, from, to) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };
const db = (v) => (20 * Math.log10(v + 1e-12)).toFixed(1);
function goertzel(a, from, to, f) {
  const w = 2 * Math.PI * f / SR, c = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  for (let i = from; i < to; i++) {
    const h = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i - from) / (to - from)); // Hann
    const s = a[i] * h + c * s1 - s2; s2 = s1; s1 = s;
  }
  return Math.sqrt(s1 * s1 + s2 * s2 - c * s1 * s2) / (to - from);
}

// A steady dyno hold at 3000 rpm, half throttle, for the spectrum check.
data.scenarios["hold-3000"] = { seconds: 5, mode: "dyno", events: [[0, "start"], [1.5, "throttle", 0.5]] };

function checkPreset(p) {
  const s = settingsFromPreset(data, p);
  const info = layoutInfo(data, s.layout, s);

  const idle = renderScenario(data, s, "idle", SR);
  const pull = renderScenario(data, s, "pull", SR);
  const blips = renderScenario(data, s, "start-and-blips", SR);
  for (const [name, r] of [["idle", idle], ["pull", pull], ["blips", blips]]) {
    for (const ch of [r.L, r.R]) for (let i = 0; i < ch.length; i++) if (!Number.isFinite(ch[i])) { fail(`${p.id} ${name}: non-finite sample at ${i}`); break; }
  }
  const idleRms = rms(idle.L, 3 * SR, 6 * SR);
  const wotRms = rms(pull.L, 3 * SR, 12 * SR);
  let peak = 0; for (const a of [pull.L, pull.R, blips.L, blips.R]) for (let i = 0; i < a.length; i++) peak = Math.max(peak, Math.abs(a[i]));
  const maxRpm = Math.max(...pull.trace.map(t => t.rpm));
  const idleTrace = idle.trace.filter(t => t.time > 3);
  const idleMean = idleTrace.reduce((a, t) => a + t.rpm, 0) / idleTrace.length;

  // Spectrum at a held speed: magnitude of each half-order (cam order) harmonic.
  // A Wankel's eccentric shaft has no cam, so its orders are counted per shaft revolution.
  // Below each engine's limit, and never below its idle (the dyno will not hold lower; a
  // governed mower "idles" at 2,900).
  const rpm = Math.max(p.idleRpm, Math.min(p.redline > 12000 ? 9000 : 3000, Math.round(0.6 * p.redline)));
  data.scenarios["hold-3000"].events = [[0, "start"], [0.01, "hold", rpm / p.redline], [1.5, "throttle", 0.5]];
  const hold = renderScenario(data, s, "hold-3000", SR);
  // Measure the mono sum: with true-dual pipes each speaker carries mostly one bank, and a
  // flat-plane V8's banks (two inline-4s) only cancel each other's order 4 in the sum.
  const mono = hold.L.map((v, i) => 0.5 * (v + hold.R[i]));
  const base = rpm / 60 * 360 / info.cycle; // Hz of one cycle
  let best = 0, bestK = 0; const mags = [];
  for (let k = 1; k <= 2 * info.cylinders + 2; k++) {
    const m = goertzel(mono, 2 * SR, 5 * SR, base * k); mags.push(m);
    if (m > best) { best = m; bestK = k; }
  }
  const expectK = info.cylinders; // events per cycle
  const fire = firingHz(info, rpm);

  say(p.id.padEnd(16), db(idleRms).padStart(7), db(wotRms).padStart(6), peak.toFixed(2).padStart(5),
    String(Math.round(maxRpm)).padStart(6), `${bestK} (${expectK}; firing ${fire.toFixed(0)} Hz)`,
    `idle ${Math.round(idleMean)}/${p.idleRpm}`);

  // Guards against a silent or broken engine, not loudness balance (the master level is set
  // so the default rear perspective has headroom; quiet presets sit around -31 dB).
  if (wotRms < 0.016) fail(`${p.id}: full throttle too quiet (${db(wotRms)} dB)`);
  if (idleRms > wotRms) fail(`${p.id}: idle louder than full throttle`);
  // A fixed-pitch propeller loads the engine so full throttle settles near 90-95% of rated rpm.
  if (maxRpm < p.redline * (p.propeller ? 0.85 : 0.97)) fail(`${p.id}: pull never reached the limiter (${Math.round(maxRpm)} of ${p.redline})`);
  if (Math.abs(idleMean - p.idleRpm) > p.idleRpm * 0.12) fail(`${p.id}: idle settles at ${Math.round(idleMean)} rpm, not ${p.idleRpm}`);
  // An even-firing engine's firing frequency must be a strong component: within 12 dB of the
  // strongest order. Uneven firing (cross-plane, odd-fire, twins) spreads energy across orders.
  // Only for one collector: with split pipes each bank's own pattern legitimately dominates
  // (a cross-plane V8's burble, a flat-plane V8's two inline-4s).
  const evenFire = info.intervals.every(v => v === info.intervals[0]) && (info.banks < 2 || s.routing === "single");
  if (evenFire && mags[expectK - 1] < best / 4) fail(`${p.id}: firing order ${expectK} is ${db(mags[expectK - 1] / best)} dB below order ${bestK}`);

  if (outDir) {
    for (const [name, r] of [["idle", idle], ["pull", pull], ["blips", blips]]) {
      writeFileSync(`${outDir}/${p.id}-${name}.wav`, Buffer.from(encodeWav(r.L, r.R, SR)));
    }
  }
}
// ---- drivetrain -------------------------------------------------------------------
const checks = {};
const s65 = () => settingsFromPreset(data, data.presets.find(p => p.id === "bmw-s65"));
const only = (s) => { Object.assign(s.mix, { exhaust: 0, intake: 0, mechanical: 0, induction: 0, road: 0, gearbox: 1 }); s.perspective = "dry"; return s; };
checks.driveScenario = () => {
  const r = renderScenario(data, s65(), "pull-and-brake", SR);
  const maxGear = Math.max(...r.trace.map(t => t.gear)), maxKmh = Math.max(...r.trace.map(t => t.speedKmh));
  const end = r.trace[r.trace.length - 1];
  // A shift passes through neutral (3 -> N -> 2), so compare against the last gear engaged.
  let downs = 0, lastGear = 0;
  for (const t of r.trace) { if (t.gear > 0) { if (lastGear > 0 && t.gear < lastGear) downs++; lastGear = t.gear; } }
  const stalled = r.trace.some(t => t.time > 2 && t.state !== "running");
  say(`  pull and brake: top gear ${maxGear}, ${maxKmh.toFixed(0)} km/h, ends at ${end.speedKmh.toFixed(1)} km/h in gear ${end.gear}, ${downs} downshifts, stalled ${stalled}`);
  if (maxGear < 4 || maxKmh < 120) fail("pull did not reach 4th gear and 120 km/h");
  if (end.speedKmh > 15) fail("brakes did not stop the car");
  if (downs < 2) fail("no automatic downshifts while braking");
  if (stalled) fail("engine stalled in the drive scenario");

  // Racing downshifts: once the next gear down fits under the redline, take it. Measure how
  // long the box stays in a gear after that point while braking, and where each shift lands.
  const car = data.drivetrain.vehicles.car, redline = data.presets.find(p => p.id === "bmw-s65").redline;
  const rpmIn = (g, kmh) => kmh / 3.6 / car.vehicle.wheelRadiusM * car.gearboxRatios[g - 1] * car.finalDrive * 60 / (2 * Math.PI);
  let late = 0, worst = 0, lastG = 0; const landings = [];
  for (const t of r.trace) {
    if (t.brake > 0 && t.gear > 1 && !t.shifting && rpmIn(t.gear - 1, t.speedKmh) < 0.95 * redline) { late++; worst = Math.max(worst, late); } else late = 0;
    if (t.gear > 0) { if (lastG > 0 && t.gear < lastG) landings.push(Math.round(rpmIn(t.gear, t.speedKmh))); lastG = t.gear; }
  }
  say(`  downshifts landed at ${landings.join(", ")} rpm (redline ${redline}); longest wait once the lower gear fit: ${(worst * 0.025).toFixed(3)} s`);
  if (worst * 0.025 > 0.15) fail("an automatic downshift waited after the lower gear fitted under the redline");
};
checks.gearLevels = () => {
  const level = (gc) => { const s = only(s65()); s.gearCut = gc; const r = renderScenario(data, s, "pull", SR); return rms(r.L, 3 * SR, 12 * SR); };
  const st = level("straight"), he = level("helical");
  say(`  gearbox-only level in a pull: straight-cut ${db(st)} dB, helical ${db(he)} dB`);
  // The whine itself differs by ~18 dB; clunks, shifter clicks and synchros are shared.
  if (20 * Math.log10(st / he) < 10) fail("straight-cut gears are not at least 10 dB louder than helical");
};
checks.gearMesh = () => {
  // Whine at the predicted mesh frequency: steady 3rd gear on a dyno-free part throttle.
  const s = only(s65()); s.gearCut = "straight"; s.shiftMode = "manual";
  data.scenarios._mesh = { seconds: 9, mode: "drive", events: [[0, "start"], [1.5, "upshift"], [2.0, "throttle", 0.6], [3.5, "upshift"], [4.6, "upshift"], [5.6, "throttle", 0.25]] };
  const r = renderScenario(data, s, "_mesh", SR);
  const seg = r.trace.filter(t => t.time > 7 && t.time < 8.5);
  const gear = seg[0].gear, rpm = seg.reduce((a, t) => a + t.rpm, 0) / seg.length;
  const ratio = data.drivetrain.vehicles.car.gearboxRatios[gear - 1], gb = data.drivetrain.vehicles.car.gearbox;
  const f = rpm / 60 * gb.pairTeethSum / (gb.headRatio + ratio);
  const on = goertzel(r.L, 7.6 * SR, 8.0 * SR, f), off = Math.max(goertzel(r.L, 7.6 * SR, 8.0 * SR, f * 1.17), goertzel(r.L, 7.6 * SR, 8.0 * SR, f * 0.85));
  say(`  gear ${gear} at ${rpm.toFixed(0)} rpm: mesh line at ${f.toFixed(0)} Hz stands ${db(on / off)} dB above its neighbourhood`);
  if (gear !== 3) fail(`manual upshifts landed in gear ${gear}, not 3rd`);
  if (on < off * 3) fail("no gear whine at the predicted mesh frequency");
};
checks.overRev = () => {
  const s = s65();
  data.scenarios._refuse = { seconds: 12, mode: "drive", events: [[0, "start"], [2.0, "throttle", 1], [10.0, "downshift"], [10.02, "downshift"]] };
  const r = renderScenario(data, s, "_refuse", SR);
  const refused = r.trace.find(t => t.refused);
  say(`  over-revving downshift: ${refused ? `refused ("${refused.refused}")` : "NOT refused"}`);
  if (!refused) fail("an over-revving downshift was not refused");
};
checks.tx = () => { for (const tx of ["sequential", "dct"]) {
  const s = s65(); s.transmission = tx;
  const r = renderScenario(data, s, "pull-and-brake", SR);
  let bad = false; for (const a of [r.L, r.R]) for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) { bad = true; break; }
  const maxGear = Math.max(...r.trace.map(t => t.gear)), end = r.trace[r.trace.length - 1];
  say(`  ${tx}: top gear ${maxGear}, ends at ${end.speedKmh.toFixed(1)} km/h, finite ${!bad}`);
  if (bad || maxGear < 4 || end.speedKmh > 15) fail(`${tx} transmission failed the pull-and-brake run`);
} };
checks.manualIdle = () => {
  const s = s65(); s.shiftMode = "manual";
  const r = renderScenario(data, s, "pull", SR);
  const moved = Math.max(...r.trace.map(t => t.speedKmh)), maxGear = Math.max(...r.trace.map(t => t.gear));
  say(`  manual shifting with no shifts: gear ${maxGear}, ${moved.toFixed(1)} km/h`);
  if (maxGear !== 0 || moved > 0.5) fail("manual shift mode left neutral without being asked");
};

checks.halfOrders = () => {
  // Cylinder-to-cylinder differences grow with load and speed (loadUnevenness, calibrated to
  // GT7's recordings): from behind, the orders below the firing order stay well down at idle
  // (the real S65: 30-52 dB) and come up to 10-18 dB under the firing order at full load near
  // the limit, where a perfectly even synth had them 30-40 dB down.
  const peakAt = (a, from, to, f) => { let m = 0; for (let d = -0.012; d <= 0.012; d += 0.004) m = Math.max(m, goertzel(a, from, to, f * (1 + d))); return m; };
  const subOrders = (rpmFrac, idle) => {
    const s = s65(); s.perspective = "rear";
    data.scenarios._uneven = idle ? { seconds: 4, mode: "free", events: [[0, "start"]] }
      : { seconds: 4, mode: "dyno", events: [[0, "start"], [0.01, "hold", rpmFrac], [1.0, "throttle", 1]] };
    const r = renderScenario(data, s, "_uneven", SR);
    const tr = r.trace.slice(Math.floor(r.trace.length * 0.6));
    const rpm = tr.reduce((t, x) => t + x.rpm, 0) / tr.length, fc = rpm / 120;
    const mid = r.L.map((v, i) => 0.5 * (v + r.R[i])), from = Math.round(2.2 * SR), to = Math.round(3.9 * SR);
    const fire = peakAt(mid, from, to, 8 * fc) ** 2;
    let sub = 0; for (let k = 1; k < 8; k++) sub += peakAt(mid, from, to, k * fc) ** 2;
    return { rpm, db: 10 * Math.log10(sub / 7 / fire) };
  };
  const idle = subOrders(0, true), top = subOrders(0.85, false);
  say(`  S65 orders below firing, from behind: idle ${idle.db.toFixed(1)} dB at ${Math.round(idle.rpm)} rpm, full load ${top.db.toFixed(1)} dB at ${Math.round(top.rpm)} rpm`);
  if (idle.db > -20) fail("the S65's idle is no longer clean (orders below firing above -20 dB)");
  if (top.db < -20 || top.db > -4) fail("at full load near the limit the S65's orders below firing are not between -20 and -4 dB");
};
checks.blowerWhine = () => {
  // A supercharger's whine radiates from its inlet (sources.blower): GT7's Hellcat has it about
  // 2.5 dB under all energy at the intake, 19.5 in the engine bay, 29 in the cabin.
  const hc = data.presets.find(p => p.id === "dodge-challenger-hellcat");
  const whineShare = (persp) => {
    const s = settingsFromPreset(data, hc); s.perspective = persp;
    const rpm = 4000;
    data.scenarios._whine = { seconds: 3.5, mode: "dyno", events: [[0, "start"], [0.01, "hold", rpm / s.redline], [1.0, "throttle", 1]] };
    const r = renderScenario(data, s, "_whine", SR);
    const mid = r.L.map((v, i) => 0.5 * (v + r.R[i])), from = Math.round(2.0 * SR), to = Math.round(3.4 * SR);
    const f = rpm / 60 * s.scRatio * data.superchargers[s.scType].lobeFactor;
    let w = 0; for (let d = -0.01; d <= 0.01; d += 0.0025) w = Math.max(w, goertzel(mid, from, to, f * (1 + d)));
    return 20 * Math.log10(w / rms(mid, from, to));
  };
  const front = whineShare("front"), bay = whineShare("bay"), cabin = whineShare("cabin");
  say(`  Hellcat whine re overall level at 4,000 rpm: intake ${front.toFixed(1)} dB, bay ${bay.toFixed(1)} dB, cabin ${cabin.toFixed(1)} dB`);
  if (!(front > bay + 8 && bay > cabin)) fail("the supercharger whine no longer radiates mostly from the intake");
};
checks.popsChannel = () => {
  // The pops have their own mixer channel: at 0 they are gone, doubling it doubles them, and it
  // never changes anything else (the random sequence is drawn the same way at every level).
  const blips = (m) => { const s = s65(); s.pops = 0.6; s.mix.pops = m; return renderScenario(data, s, "start-and-blips", SR).L; };
  const a0 = blips(0), a1 = blips(data.defaults.mix.pops), a2 = blips(2 * data.defaults.mix.pops);
  let pk0 = 0, pkP = 0, nonlin = 0;
  for (let i = 0; i < a0.length; i++) {
    const p1 = a1[i] - a0[i], p2 = a2[i] - a0[i];
    pk0 = Math.max(pk0, Math.abs(a0[i])); pkP = Math.max(pkP, Math.abs(p1)); nonlin = Math.max(nonlin, Math.abs(p2 - 2 * p1));
  }
  const W = 2400, loud = (f) => { let m = 0; for (let i = 0; i + W < a0.length; i += 600) { let e = 0; for (let j = i; j < i + W; j++) { const v = f(j); e += v * v; } m = Math.max(m, Math.sqrt(e / W)); } return m; };
  const lE = loud(i => a0[i]), lP = loud(i => a1[i] - a0[i]);
  say(`  pops channel, loudest 50 ms: engine ${db(lE)} dBFS, pops ${db(lP)} dBFS`);
  if (lP > lE) fail("pops at the default mixer level are louder than the engine at its loudest");
  say(`  pops channel: engine peak ${db(pk0)} dBFS, pops at the default ${db(pkP)} dBFS, doubling error ${db(nonlin)} dB re full scale`);
  if (pkP < 1e-4) fail("the pops channel at its default made no pops");
  if (pkP > 2.5 * pk0) fail("pops at the default mixer level are more than 8 dB above the engine's peak");
  if (nonlin > 0.25 * pkP) fail("the pops channel does not scale the pops linearly");
};


// ---- intake waves, driveline, fly-by, flutter, afterfire ----------------------------
const peakNear = (a, from, to, f, span = 0.03) => { let m = 0, at = f; for (let d = -span; d <= span; d += span / 40) { const g = goertzel(a, from, to, f * (1 + d)); if (g > m) { m = g; at = f * (1 + d); } } return at; };
checks.intakeWaves = () => {
  // Passive pipes: whatever goes in must die away, for every preset and any throttle.
  let worst = 0, who = "";
  for (const p of data.presets) {
    const c = buildConfig(data, settingsFromPreset(data, p));
    if (!c.manifold) { fail(`${p.id} has no intake manifold`); continue; }
    for (const plate of [0.02, 1]) {
      const m = new IntakeManifold(SR); m.configure(c.manifold);
      let early = 0, late = 0;
      for (let i = 0; i < SR; i++) { if (i === 0) m.u[0] = 1; const y = m.run(plate, 0); if (i < 4800) early += y * y; if (i > SR - 4800) late += y * y; }
      const r = Math.sqrt(late / early); if (!(r <= worst)) { worst = r; who = p.id; }
    }
  }
  say(`  intake waves: a single pulse has decayed to ${db(worst)} dB after a second (slowest: ${who})`);
  if (!(worst < 0.003)) fail("the intake manifold rings on or grows");
};
checks.shuffle = () => {
  // Snap the throttle open at low speed: the shafts wind up past their final torque and ring at
  // the driveline's own frequency, faster in a higher gear.
  const ring = (gears) => {
    const s = s65(); s.shiftMode = "manual";
    const ev = [[0, "start"], [1.5, "upshift"], [2.0, "throttle", 0.5]]; let t = 3.2;
    for (let g = 1; g < gears; g++) { ev.push([t, "upshift"]); t += 1.1; }
    ev.push([t, "throttle", 0], [t + 1.0, "throttle", 1]);
    data.scenarios._tip = { seconds: t + 2, mode: "drive", events: ev };
    const tr = renderScenario(data, s, "_tip", 16000).trace.filter(x => x.time > t + 1.02);
    // Settled torque: the mean over 0.3-0.85 s, before 1st gear runs into the limiter.
    const y = tr.map(x => x.shaftTorque), set = tr.filter(x => x.time > t + 1.3 && x.time < t + 1.85);
    const end = set.reduce((a, x) => a + x.shaftTorque, 0) / set.length;
    const pk = []; for (let i = 1; i < y.length - 1; i++) if (y[i] > y[i - 1] && y[i] >= y[i + 1] && y[i] > end) pk.push(tr[i].time);
    return { gear: tr[0].gear, over: Math.max(...tr.filter(x => x.time < t + 1.5).map(x => x.shaftTorque)) / end, hz: pk.length > 1 ? 1 / (pk[1] - pk[0]) : 0 };
  };
  const a = ring(1), b = ring(3);
  say(`  throttle snapped open: gear ${a.gear} shaft torque peaks ${a.over.toFixed(2)}x, rings at ${a.hz.toFixed(1)} Hz; gear ${b.gear} ${b.over.toFixed(2)}x, ${b.hz.toFixed(1)} Hz`);
  if (a.over < 1.08 || a.over > 2.5) fail("no driveline surge (or too much) when the throttle snaps open");
  if (a.hz < 1.5 || a.hz > 8 || b.hz < a.hz) fail("the driveline does not ring at 1.5-8 Hz, faster in 3rd than in 1st");
};
checks.flyby = () => {
  // A pure tone driven past at a steady speed: pitch must follow c / (c -/+ v) and level 1 / r.
  const v = 40, C = 343, f0 = 500, V = data.perspectives.roadside.flyby, fb = new FlyBy(SR), out = [];
  fb.configure({ ...V, startM: 150, approachM: 400, roadReflection: 0 });
  const secs = 300 / v;
  for (let i = 0; i < secs * SR; i++) { if (i % 128 === 0) fb.block(v, true, 128 / SR); const x = Math.sin(2 * Math.PI * f0 * i / SR); fb.tick(0, x); out.push(fb.L + fb.R); }
  const near = peakNear(out, SR, 1.6 * SR, f0 * C / (C - v), 0.06), far = peakNear(out, (secs - 1) * SR, (secs - 0.4) * SR, f0 * C / (C + v), 0.06);
  let step = 0; for (let i = 1; i < out.length; i++) step = Math.max(step, Math.abs(out[i] - out[i - 1]));
  const l = rms(out, 1 * SR, 1.2 * SR), mid = rms(out, 3.6 * SR, 3.9 * SR);
  say(`  fly-by of a ${f0} Hz tone at ${v} m/s: ${near.toFixed(1)} Hz coming (theory ${(f0 * C / (C - v)).toFixed(1)}), ${far.toFixed(1)} Hz going (${(f0 * C / (C + v)).toFixed(1)}); ${db(mid / l)} dB louder beside you`);
  if (Math.abs(near / (f0 * C / (C - v)) - 1) > 0.01 || Math.abs(far / (f0 * C / (C + v)) - 1) > 0.01) fail("the fly-by's Doppler shift is off by more than 1%");
  if (mid < 5 * l) fail("the fly-by is not much louder beside the listener");
  if (step > 0.3) fail("the fly-by clicks");
  const r = renderScenario(data, s65(), "flyby", SR);
  const passes = r.trace.filter((t, i) => i && r.trace[i - 1].passM < 0 && t.passM >= 0).length;
  let pk = 0; for (const a of [r.L, r.R]) for (const x of a) pk = Math.max(pk, Math.abs(x));
  say(`  fly-by scenario: passes ${passes} times, peak ${pk.toFixed(2)}`);
  if (passes < 2 || !(pk > 0.03 && pk < 1)) fail("the fly-by scenario does not pass twice at a sane level");
};
checks.flutter = () => {
  const run = (size) => {
    const S = new CompressorSurge(SR), at = []; S.start(1);
    let up = false, end = 0;
    for (let i = 0; i < 3 * SR; i++) { const y = S.run(Math.exp(-i / SR / 0.6), 0, size, data.physics.surge); if (!Number.isFinite(y)) { fail("surge went non-finite"); return null; } if (y > 0) end = i / SR; const neg = S.flow < -0.05; if (neg && !up) at.push(i / SR); up = neg; }
    return { n: at.length, first: 1 / (at[2] - at[1]), last: 1 / (at.at(-1) - at.at(-2)), end };
  };
  const a = run(0.2), b = run(1);
  say(`  flutter, small turbo: ${a.n} reversals, ${a.first.toFixed(1)} -> ${a.last.toFixed(1)} Hz over ${a.end.toFixed(2)} s; large: ${b.n}, ${b.first.toFixed(1)} -> ${b.last.toFixed(1)} Hz`);
  if (!(a.n >= 4 && b.n >= 3)) fail("a closed throttle does not surge the compressor");
  if (!(a.first < 35 && b.first > 4 && a.first > b.first && a.last < a.first)) fail("flutter is not 4-35 Hz, slowing down, and slower for a large turbo");
};
checks.afterfire = () => {
  // Pops need heat: the same lift from the limiter, cold and hot.
  const count = (heat, pops) => {
    const s = s65(); s.pops = pops;
    data.scenarios._lift = { seconds: 4, mode: "free", events: [[0, "start"], [1.5, "throttle", 1], [2.6, "throttle", 0]] };
    const D = structuredClone(data); Object.assign(D.physics.afterfire, heat ? {} : { idleHeat: 0, heatUpSec: 1e6, heatDownSec: 1e-3 });
    const on = renderScenario(D, s, "_lift", SR).L; s.mix.pops = 0; const off = renderScenario(D, s, "_lift", SR).L;
    let n = 0, last = -1; for (let i = 0; i < on.length; i++) if (Math.abs(on[i] - off[i]) > 2e-3) { if (i - last > 0.03 * SR) n++; last = i; }
    return n;
  };
  const hot = count(true, 0.6), cold = count(false, 0.6), none = count(true, 0);
  say(`  afterfire on a rev and lift: ${hot} bursts hot, ${cold} cold, ${none} with pops at 0`);
  if (hot < 1) fail("no afterfire with a hot exhaust");
  if (cold || none) fail("afterfire without heat, or with pops at 0");
};

// ---- run the jobs -------------------------------------------------------------------
const run = (name) => { failures = 0; lines = []; if (name.startsWith("@")) checks[name.slice(1)](); else checkPreset(data.presets.find(p => p.id === name)); return { failures, lines }; };
if (!isMainThread) {
  parentPort.on("message", (name) => { let r; try { r = run(name); } catch (e) { r = { failures: 1, lines: [`  FAIL ${name}: ${e.stack}`] }; } parentPort.postMessage(r); });
} else {
  const jobs = [...Object.keys(checks).map(k => "@" + k), ...data.presets.map(p => p.id)], done = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(nJobs, jobs.length) }, () => new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { outDir } });
    let name;
    const give = () => { if (next >= jobs.length) { w.terminate(); return resolve(); } name = jobs[next++]; w.postMessage(name); };
    w.on("message", (r) => { done.set(name, r); give(); }); w.on("error", reject); give();
  })));
  const report = (keep) => { for (const j of jobs.filter(keep)) for (const l of done.get(j).lines) console.log(l); };
  console.log("preset".padEnd(16), "idle dB", "WOT dB", "peak", "maxRpm", "strongest order @3000 (expected firing order)");
  report(j => !j.startsWith("@"));
  console.log("\ndrivetrain and sources (BMW S65 preset unless named):");
  report(j => j.startsWith("@"));
  const total = [...done.values()].reduce((a, r) => a + r.failures, 0);
  console.log(total ? `\n${total} failure(s)` : `\nall checks passed (${jobs.length} jobs)`);
  process.exit(total ? 1 : 0);
}

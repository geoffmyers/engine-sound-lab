// Intake manifold: pressure waves running both ways through one runner per cylinder, a plenum
// with length, the throttle and the inlet duct. Plain JS (AudioWorklet and Node).
//
//   valve 1 ==runner== o                      Each `o` is a junction on the plenum: the wave
//   valve 2 ==runner== o---plenum---throttle   from one runner reaches every other runner and
//   valve 3 ==runner== o            |          the throttle, and part of it comes back.
//                                  duct ---> open inlet, which radiates
//
// Why the plenum is a line and not a single volume: with one lumped volume every cylinder looks
// the same from the inlet, and the half orders vanish (measured: such a model came out 13-25 dB
// more even than Gran Turismo 7's intake recordings). In a real manifold the runners join at
// different distances from the throttle, so each cylinder is heard through its own path.
//
// Waves are pressure waves in units of the source pulses; admittances are relative pipe areas.
import { clamp, OnePole } from "./dsp-util.js";

const MAX_CYL = 28;

export class IntakeManifold {
  constructor(sampleRate) {
    this.sr = sampleRate;
    // One shared ring buffer, one lane per travelling wave: runner out/back, plenum out/back.
    let n = 1; while (n < 0.012 * sampleRate) n <<= 1;
    this.size = n; this.mask = n - 1; this.w = 0;
    this.lanes = 4 * MAX_CYL + 2;
    this.buf = new Float32Array(n * this.lanes);
    this.u = new Float64Array(MAX_CYL);      // flow each valve draws this sample (set by the engine)
    this.open = new Float64Array(MAX_CYL);   // how far each valve is open, 0..1
    this.lossR = new Float64Array(MAX_CYL);  // wall-loss filter states, runner back wave
    this.lossP = new Float64Array(MAX_CYL);
    this.tip = new OnePole(); this.rad = new OnePole();
    this.uPrev = 0; this.n = 0;
  }

  // m: a resolved manifold (engine-config.js intakeManifold): node per cylinder, lengths in m.
  configure(m) {
    const sr = this.sr, c = m.speedOfSound;
    this.m = m; this.n = m.nodeOf.length; this.nodes = m.nodes;
    this.dRun = m.runnerM.map(l => clamp(l / c * sr, 1, this.size - 3));
    this.dSeg = clamp(m.nodeSpacingM / c * sr, 1, this.size - 3);
    this.dDuct = clamp(m.ductM / c * sr, 1, this.size - 3);
    this.Yr = m.runnerArea; this.Yp = m.plenumArea; this.Yd = m.ductArea;
    this.aLoss = 1 - Math.exp(-2 * Math.PI * m.wallLossHz / sr);
    this.tip.set(m.tipHz, sr); this.rad.set(m.radiationKneeHz, sr);
    this.byNode = Array.from({ length: m.nodes }, () => []);
    m.nodeOf.forEach((k, i) => this.byNode[k].push(i));
    this.buf.fill(0); this.lossR.fill(0); this.lossP.fill(0); this.uPrev = 0;
  }

  rd(lane, d) {
    const p = this.w - d, i = Math.floor(p), f = p - i, o = lane * this.size;
    return this.buf[o + (i & this.mask)] * (1 - f) + this.buf[o + ((i + 1) & this.mask)] * f;
  }

  // One sample. plate: throttle opening 0..1. noise: turbulence made at the throttle.
  // Returns the sound radiated by the inlet.
  run(plate, noise) {
    const { buf, size, w, n, nodes, Yr, Yp, Yd, aLoss } = this, m = this.m;
    const RO = 0, RB = MAX_CYL, PO = 2 * MAX_CYL, PB = 3 * MAX_CYL, DO = 4 * MAX_CYL, DB = DO + 1;
    // The far wall of the plenum (behind node 0) reflects; the throttle ends the other side.
    let fromLeft = 0.96 * this.rd(PB, this.dSeg);
    for (let k = 0; k < nodes; k++) {
      const last = k === nodes - 1;
      const fromRight = last ? this.pThr || 0 : this.rd(PB + k + 1, this.dSeg);
      let num = Yp * (fromLeft + fromRight), den = 2 * Yp;
      const at = this.byNode[k];
      for (let j = 0; j < at.length; j++) {
        const i = at[j], p = this.rd(RO + i, this.dRun[i]);
        this.lossR[i] += aLoss * (p - this.lossR[i]);
        num += Yr * this.lossR[i]; den += Yr;
      }
      const P = 2 * num / den;
      for (let j = 0; j < at.length; j++) { const i = at[j]; buf[(RB + i) * size + w] = P - this.lossR[i]; }
      buf[(PB + k) * size + w] = P - fromLeft;           // travelling away from the throttle
      buf[(PO + k) * size + w] = P - fromRight;          // travelling towards it
      if (!last) {
        const o = this.rd(PO + k, this.dSeg);
        this.lossP[k] += aLoss * (o - this.lossP[k]);
        fromLeft = this.lossP[k];
      }
    }
    // Throttle: a resistance in series between the plenum's end and the duct. Closed, it
    // reflects the plenum's waves and hides the engine from the inlet.
    const pIn = this.rd(PO + nodes - 1, this.dSeg), dIn = this.rd(DB, this.dDuct);
    const g = 1 / (1 / Yp + 1 / Yd + m.plateResistance / Math.max(0.01, plate));
    const q = 2 * (pIn - dIn) * g + noise;               // flow from the plenum into the duct
    this.pThr = pIn - q / Yp;
    buf[DO * size + w] = dIn + q / Yd;
    // The open inlet: low frequencies turn back inverted, and what leaves is heard.
    const out = this.rd(DO, this.dDuct), back = -m.tipReflection * this.tip.run(out);
    buf[DB * size + w] = back;
    // Valves: closed they reflect everything, open the cylinder swallows part of the wave.
    for (let i = 0; i < n; i++) {
      const b = this.rd(RB + i, this.dRun[i]);
      buf[(RO + i) * size + w] = b * (m.valveReflection - m.valveAbsorption * this.open[i]) + this.u[i] / Yr;
      this.u[i] = 0; this.open[i] = 0;
    }
    this.w = (w + 1) & this.mask;
    // A small opening radiates the derivative of its flow, up to the knee where it beams.
    const flow = (out - back) * Yd, y = this.rad.run(flow - this.uPrev) * this.sr / 1000;
    this.uPrev = flow;
    return y;
  }
}

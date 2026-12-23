// A car driving past a listener at the roadside. The sound is written into a delay line as it is
// made and read back distance / speed of sound later, so the Doppler shift needs no pitch
// shifting: a shortening delay raises the pitch, a lengthening one lowers it. What counts is where
// the car was when the sound left it, so its past positions are kept beside the sound. The engine and
// intake are heard from ahead, the exhaust from behind; distance dulls and quietens both, and a
// second, slightly longer path bounces off the road. Plain JS (AudioWorklet and Node).
import { clamp, OnePole } from "./dsp-util.js";

const C = 343;

export class FlyBy {
  constructor(sampleRate) {
    this.sr = sampleRate; this.f = null; this.buf = new Float32Array(4); this.pos = new Float64Array(4); this.mask = 3; this.d = 0; this.w = 0;
    this.s = 0; this.env = 0; this.jump = null; this.still = 0; this.k = 0; this.filled = 0;
    this.shadow = new OnePole(); this.air = new OnePole(); this.bounce = new OnePole();
    this.L = 0; this.R = 0;
  }

  // f: { lateralM, approachM, startM, ... } from engine-data.json perspectives[].flyby
  configure(f) {
    const key = JSON.stringify(f);
    if (key === this.key) return;
    this.key = key; this.f = f;
    let n = 1; while (n < (1.1 * f.approachM + f.lateralM) / C * this.sr + 64) n <<= 1;
    if (n !== this.buf.length) { this.buf = new Float32Array(n); this.pos = new Float64Array(n); this.mask = n - 1; this.w = 0; }
    this.shadow.set(f.shadowHz, this.sr);
    this.place(-f.startM);
  }

  // Put the car somewhere else on its line. It fades out first: a sudden change of distance
  // would sweep the delay and squeal.
  place(s) { this.jump = s; }

  // Once per block: v in m/s. moving: false parks the car beside the listener.
  block(v, moving, dt) {
    const f = this.f;
    this.v = moving ? v : 0;
    if (this.jump !== null) return;
    if (!moving) { if (this.s !== 0) this.place(0); return; }
    if (this.s > f.approachM) this.place(-f.approachM);
    // A car that stops far down the road would leave the listener with nothing: bring it back.
    this.still = v < 0.5 ? this.still + dt : 0;
    if (this.still > 1.5 && Math.abs(this.s) > f.startM + 1) { this.still = 0; this.place(-f.startM); }
  }

  range(s) { return Math.sqrt(s * s + this.f.lateralM * this.f.lateralM); }

  read(d) {                                          // four-point Hermite interpolation
    const p = this.w - d, i = Math.floor(p), t = p - i, b = this.buf, m = this.mask;
    const a = b[(i - 1) & m], x = b[i & m], y = b[(i + 1) & m], z = b[(i + 2) & m];
    const c1 = 0.5 * (y - a), c2 = a - 2.5 * x + 2 * y - 0.5 * z, c3 = 0.5 * (z - a) + 1.5 * (x - y);
    return ((c3 * t + c2) * t + c1) * t + x;
  }

  // One sample: what the exhaust and the front of the car radiate. Sets this.L and this.R.
  tick(exhaust, engine) {
    const f = this.f, sr = this.sr;
    if (this.jump !== null) {
      this.env -= 1 / (0.12 * sr);
      if (this.env <= 0) { this.env = 0; this.s = this.jump; this.jump = null; this.k = 0; this.filled = 0; this.buf.fill(0); this.pos.fill(this.s); this.d = this.range(this.s) / C * sr; }
    }
    this.s += this.v / sr;
    const ahead = 0.5 * (1 - this.s / this.range(this.s));            // 1 while it comes at you, 0 once it has gone
    const sh = this.shadow.run(exhaust);
    this.buf[this.w] = exhaust * (1 - ahead) + sh * ahead * f.exhaustAhead + engine * (ahead + (1 - ahead) * f.engineBehind);
    this.pos[this.w] = this.s;
    // The sound arriving now left the car d samples ago, from range d * C: solved by iteration
    // from the last sample's answer (each pass shrinks the error by v / C).
    let se = this.s, r = 0;
    for (let i = 0; i < 2; i++) {
      const q = this.w - this.d, j = Math.floor(q), t = q - j;
      se = this.pos[j & this.mask] * (1 - t) + this.pos[(j + 1) & this.mask] * t;
      r = this.range(se); this.d = r / C * sr;
    }
    this.w = (this.w + 1) & this.mask;
    if ((this.k++ & 31) === 0) {
      this.air.set(clamp(f.airHzM / r, 400, sr * 0.45), sr); // air absorbs high frequencies with distance
      this.bounce.set(f.roadHz, sr);
    }
    const d = this.d + 3;
    // Road reflection: the image source below the road, at the two heights.
    const hs = f.sourceHeightM, hl = f.listenerHeightM;
    const extra = (Math.sqrt(r * r + (hs + hl) ** 2) - Math.sqrt(r * r + (hs - hl) ** 2)) / C * sr;
    let y = 0;
    if (this.filled > d + extra + 4) {
      if (this.jump === null) this.env = Math.min(1, this.env + 1 / (0.12 * sr));
      y = this.air.run(this.read(d) + f.roadReflection * this.bounce.run(this.read(d + extra)));
      y *= this.env * f.lateralM / r;
    }
    this.filled++;
    const a = (se / r + 1) * Math.PI / 4;        // it crosses from left to right
    this.L = y * Math.cos(a) * Math.SQRT2; this.R = y * Math.sin(a) * Math.SQRT2;
  }
}

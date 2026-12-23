// Compressor surge: the flutter of a turbo with no blow-off valve. Snap the throttle shut and the
// compressor pushes into a closed pipe until the pressure throws the flow backwards through the
// wheel; the pipe empties, the wheel catches again, and it repeats, slower as the wheel slows.
//
// The model is Greitzer's (1976) with the cubic compressor curve of Moore and Greitzer (1986): the
// flow through the wheel and the pressure in the charge pipe, both scaled by wheel speed. Nothing
// times the pulses; they are the limit cycle of these two equations.
// Plain JS (AudioWorklet and Node).
import { TAU, clamp } from "./dsp-util.js";

export class CompressorSurge {
  constructor(sampleRate) { this.dt = 1 / sampleRate; this.on = false; this.flow = 0; this.press = 0; this.out = 0; }

  start(strength) {
    this.on = true; this.strength = strength;
    this.flow = 0.5; this.press = 0.66;              // on the curve just below its peak
  }

  // speed: turbo shaft speed 0..1. throttle 0..1. S: engine-data.json physics.surge.
  // Returns the loudness of the air rushing through the wheel (0 when quiet).
  run(speed, throttle, turboSize, S) {
    if (!this.on) return 0;
    if (speed < S.endSpeed || throttle > S.endThrottle) { this.on = false; return 0; }
    const rate = TAU * (S.smallHz + (S.largeHz - S.smallHz) * turboSize) * (S.rateFloor + (1 - S.rateFloor) * speed);
    const W = 0.25, H = 0.18, p0 = 0.3, q = this.flow / W;
    const curve = q >= 0 ? p0 + H * (1 + 1.5 * (q - 1) - 0.5 * (q - 1) ** 3) : p0 + 0.5 * H * q * q;
    const leak = (S.leak + 2 * throttle) * Math.sqrt(Math.max(0, this.press));
    const B = S.greitzerB;
    this.flow = clamp(this.flow + rate * B * (curve - this.press) * this.dt, -2, 2);
    this.press = clamp(this.press + rate / B * (this.flow - leak) * this.dt, 0, 2);
    const back = Math.max(0, -this.flow), fwd = Math.max(0, this.flow);
    return this.strength * speed * S.level * (back + S.forward * fwd);
  }
}

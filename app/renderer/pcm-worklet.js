// Plays raw PCM chunks (from the Stream Out plugin or FL capture) into the audio graph,
// so they can become a WebRTC audio track. Keeps a small jitter buffer (~50 ms) and drops
// audio if it falls more than ~200 ms behind, so the stream stays close to real time.
const TARGET = 0.05; // seconds buffered before playing
const MAX = 0.2; // seconds; beyond this, skip ahead

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = sampleRate * 2; // 2 s ring, frames
    this.ring = new Float32Array(this.cap * 2);
    this.r = 0;
    this.w = 0;
    this.count = 0;
    this.playing = false;
    this.frac = 0; // resampler position
    this.last = [0, 0]; // previous input frame, for interpolation
    this.port.onmessage = (e) => this.push(e.data);
  }

  write(l, r) {
    if (this.count >= this.cap) return;
    this.ring[this.w * 2] = l;
    this.ring[this.w * 2 + 1] = r;
    this.w = (this.w + 1) % this.cap;
    this.count++;
  }

  push({ samples, rate, channels }) {
    const frames = Math.floor(samples.length / channels);
    const L = (i) => (i < 0 ? this.last[0] : samples[i * channels]);
    const R = (i) => (i < 0 ? this.last[1] : samples[i * channels + (channels > 1 ? 1 : 0)]);
    if (rate === sampleRate) {
      for (let i = 0; i < frames; i++) this.write(L(i), R(i));
    } else {
      // Linear resampling to the context rate (e.g. FL at 44.1 kHz -> 48 kHz).
      const step = rate / sampleRate;
      let t = this.frac;
      for (; t < frames; t += step) {
        const i = Math.floor(t) - 1; // index -1 is the last frame of the previous chunk
        const f = t - Math.floor(t);
        this.write(L(i) + (L(i + 1) - L(i)) * f, R(i) + (R(i + 1) - R(i)) * f);
      }
      this.frac = t - frames;
    }
    if (frames > 0) this.last = [L(frames - 1), R(frames - 1)];
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    if (!this.playing) {
      if (this.count < TARGET * sampleRate) {
        L.fill(0);
        R.fill(0);
        return true;
      }
      this.playing = true;
    }
    if (this.count > MAX * sampleRate) {
      const skip = this.count - Math.floor(TARGET * sampleRate);
      this.r = (this.r + skip) % this.cap;
      this.count -= skip;
    }
    for (let i = 0; i < n; i++) {
      if (this.count > 0) {
        L[i] = this.ring[this.r * 2];
        R[i] = this.ring[this.r * 2 + 1];
        this.r = (this.r + 1) % this.cap;
        this.count--;
      } else {
        L[i] = 0;
        R[i] = 0;
        this.playing = false; // ran dry: build the buffer up again
      }
    }
    return true;
  }
}

registerProcessor('pcm-player', PcmPlayer);

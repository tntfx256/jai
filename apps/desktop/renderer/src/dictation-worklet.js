// The composer's dictation capture (docs/voice-plan.md, Step 3). It runs in an AudioContext made at 16 kHz, so Chromium has already
// resampled the microphone: this turns each 100 ms of mono float samples into 16-bit little-endian PCM for the speech helper, with the
// block's loudness (RMS, 0 to 1) for the level meter. A `flush` message sends what is left of the last block.
const BLOCK = 1600;

class DictationCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(BLOCK);
    this.length = 0;
    this.squares = 0;
    this.port.onmessage = (event) => {
      if (event.data === "flush") this.send();
    };
  }

  send() {
    if (this.length === 0) return;
    const pcm = this.samples.slice(0, this.length);
    const level = Math.sqrt(this.squares / this.length);
    this.port.postMessage({ pcm: pcm.buffer, level }, [pcm.buffer]);
    this.length = 0;
    this.squares = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      this.squares += sample * sample;
      this.samples[this.length++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      if (this.length === BLOCK) this.send();
    }
    return true;
  }
}

registerProcessor("dictation-capture", DictationCapture);

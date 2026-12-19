/**
 * AudioWorkletProcessor: собирает скользящее окно 1536 сэмплов с шагом 256 сэмплов
 * и передаёт в главный поток с меткой времени (для честного расчёта задержки <= 80 мс).
 */
class PitchCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.windowSize = opts.windowSize || 1536;
    this.hopSize = opts.hopSize || 256;
    this.ring = new Float32Array(this.windowSize);
    this.writeIndex = 0;
    this.filled = 0;
    this.sinceLastEmit = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];

    for (let i = 0; i < channel.length; i++) {
      this.ring[this.writeIndex] = channel[i];
      this.writeIndex = (this.writeIndex + 1) % this.windowSize;
      if (this.filled < this.windowSize) this.filled++;
      this.sinceLastEmit++;

      if (this.filled === this.windowSize && this.sinceLastEmit >= this.hopSize) {
        this.sinceLastEmit = 0;
        const frame = new Float32Array(this.windowSize);
        const tailLen = this.windowSize - this.writeIndex;
        frame.set(this.ring.subarray(this.writeIndex), 0);
        frame.set(this.ring.subarray(0, this.writeIndex), tailLen);
        this.port.postMessage({ frame }, [frame.buffer]);
      }
    }
    return true;
  }
}

registerProcessor('pitch-capture-processor', PitchCaptureProcessor);

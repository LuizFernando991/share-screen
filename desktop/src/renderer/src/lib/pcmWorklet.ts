/**
 * Windows system audio player: an AudioWorklet that receives the native
 * loopback capture (interleaved s16le stereo, 48 kHz) straight from the main
 * process through a MessagePort and plays it into a MediaStreamDestination,
 * which is published as ScreenShareAudio.
 *
 * Why a worklet with its own port: the old ScriptProcessor ran on the
 * renderer's main thread with an unbounded queue, so every UI stall and the
 * clock drift between the capture device and the AudioContext piled up as
 * delay that never went away. Here neither the delivery (main process →
 * worklet port) nor the playback (audio thread) touches the renderer's main
 * thread, and the backlog is kept at ~20 ms: past MAX it skips the oldest
 * samples back to TARGET. WebRTC timestamps audio when it leaves this
 * buffer, so lip sync cannot compensate for time spent here: it has to stay
 * small.
 *
 * Loaded from a Blob URL because the packaged app runs from file://, where
 * a worklet module cannot be fetched.
 */
export const PCM_WORKLET_NAME = 'pcm-player'

/** Backlog kept after a skip, and the ceiling that triggers it (frames at 48 kHz). */
export const PCM_TARGET_FRAMES = 960 // 20 ms
export const PCM_MAX_FRAMES = 2880 // 60 ms

export interface PcmWorkletStats {
  /** Frames queued right now. */
  queued: number
  /** Highest backlog since the last report. */
  peak: number
  /** Times the backlog passed the ceiling and was trimmed. */
  skips: number
  /** Render quanta that ran out of audio (silence or a delivery hiccup). */
  underruns: number
}

export const PCM_WORKLET_SOURCE = `
const CAPACITY = 48000
class PcmPlayer extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const o = options.processorOptions
    this.target = o.targetFrames
    this.max = o.maxFrames
    this.left = new Float32Array(CAPACITY)
    this.right = new Float32Array(CAPACITY)
    this.readAt = 0
    this.writeAt = 0
    this.queued = 0
    this.peak = 0
    this.skips = 0
    this.underruns = 0
    this.sinceReport = 0
    this.port.onmessage = (e) => {
      const source = e.data && e.data.port
      if (source) source.onmessage = (m) => this.push(m.data)
    }
  }
  push(data) {
    if (!data || !data.byteLength) return
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let frames = bytes.byteLength >> 2
    let first = 0
    if (frames > CAPACITY - this.max) first = frames - (CAPACITY - this.max)
    for (let i = first; i < frames; i++) {
      this.left[this.writeAt] = view.getInt16(i * 4, true) / 32768
      this.right[this.writeAt] = view.getInt16(i * 4 + 2, true) / 32768
      this.writeAt = (this.writeAt + 1) % CAPACITY
    }
    this.queued += frames - first
    if (this.queued > this.peak) this.peak = this.queued
    if (this.queued > this.max) {
      const drop = this.queued - this.target
      this.readAt = (this.readAt + drop) % CAPACITY
      this.queued = this.target
      this.skips++
    }
  }
  process(_inputs, outputs) {
    const out = outputs[0]
    const left = out[0]
    const right = out[1] || out[0]
    const n = left.length
    const take = Math.min(n, this.queued)
    for (let i = 0; i < take; i++) {
      left[i] = this.left[this.readAt]
      right[i] = this.right[this.readAt]
      this.readAt = (this.readAt + 1) % CAPACITY
    }
    for (let i = take; i < n; i++) {
      left[i] = 0
      right[i] = 0
    }
    this.queued -= take
    if (take < n) this.underruns++
    this.sinceReport += n
    if (this.sinceReport >= sampleRate) {
      this.sinceReport = 0
      this.port.postMessage({ queued: this.queued, peak: this.peak, skips: this.skips, underruns: this.underruns })
      this.peak = this.queued
    }
    return true
  }
}
registerProcessor('${PCM_WORKLET_NAME}', PcmPlayer)
`

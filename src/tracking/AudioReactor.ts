/**
 * Music analysis for TraceVerse.
 *
 * The analyser is sampled independently from the visual render loop. This is
 * important during high-resolution recording: a slower canvas frame rate must
 * not lower the audio-analysis rate or make the music appear less reactive.
 */
export interface AudioFeatures {
  level: number;
  bass: number;
  mid: number;
  treble: number;
  kick: number;
  beat: number;
}

export class AudioReactor {
  reactionEnabled = true;
  musicOnly = false;

  get contextState(): AudioContextState | 'none' {
    return this.audioContext?.state ?? 'none';
  }

  private get signalReady(): boolean {
    if (!this.isActive || this.audioContext?.state !== 'running') return false;
    if (this.audioEl && (this.audioEl.paused || this.audioEl.ended)) return false;
    return true;
  }

  get motionEnergy(): number {
    return this.reactionEnabled ? Math.max(this.level, this.kick * 0.9) : 0;
  }

  get visualLevel(): number {
    return this.motionEnergy;
  }

  get features(): AudioFeatures {
    if (!this.reactionEnabled || !this.signalReady) {
      return { level: 0, bass: 0, mid: 0, treble: 0, kick: 0, beat: 0 };
    }
    return {
      level: this.level,
      bass: this.bass,
      mid: this.mid,
      treble: this.treble,
      kick: this.kick,
      beat: this.beatPulse,
    };
  }

  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private dataArray: Uint8Array<ArrayBuffer> | null = null;
  private previousSpectrum: Float32Array | null = null;
  private micStream: MediaStream | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private sourceNode: AudioNode | null = null;
  private destinationNode: MediaStreamAudioDestinationNode | null = null;
  private silentSink: GainNode | null = null;
  private analysisTimer: number | null = null;

  private smoothedLevel = 0;
  private smoothedBass = 0;
  private smoothedMid = 0;
  private smoothedTreble = 0;
  private bassAverage = 0;
  private kickPulse = 0;
  private beatPulse = 0;
  private lastUpdateAt: number | null = null;
  private lastKickAt = -Infinity;
  private lastBeatAt = -Infinity;
  private triggered = false;

  get isActive(): boolean {
    return this.analyser !== null;
  }

  get source(): 'mic' | 'music' | 'none' {
    if (!this.isActive) return 'none';
    return this.audioEl ? 'music' : 'mic';
  }

  get audioStream(): MediaStream | null {
    return this.destinationNode?.stream ?? null;
  }

  get level(): number {
    return this.signalReady ? Math.max(this.smoothedLevel, this.beatPulse) : 0;
  }

  get bass(): number {
    return this.signalReady ? this.smoothedBass : 0;
  }

  get mid(): number {
    return this.signalReady ? this.smoothedMid : 0;
  }

  get treble(): number {
    return this.signalReady ? this.smoothedTreble : 0;
  }

  get kick(): number {
    return this.signalReady ? this.kickPulse : 0;
  }

  get hasTrack(): boolean {
    return this.audioEl !== null;
  }

  get isPaused(): boolean {
    return this.audioEl?.paused ?? false;
  }

  get currentTime(): number {
    return this.audioEl?.currentTime ?? 0;
  }

  get duration(): number {
    return this.audioEl?.duration ?? 0;
  }

  pause(): void {
    this.audioEl?.pause();
    this.clearSignal();
  }

  resume(): void {
    void this.audioContext?.resume();
    void this.audioEl?.play();
  }

  seekBy(deltaSeconds: number): void {
    const el = this.audioEl;
    if (!el || !Number.isFinite(el.duration)) return;
    el.currentTime = Math.min(Math.max(el.currentTime + deltaSeconds, 0), el.duration);
  }

  async start(): Promise<void> {
    this.teardownSource();
    if (!this.audioContext) this.audioContext = new AudioContext();
    this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const source = this.audioContext.createMediaStreamSource(this.micStream);
    this.attachSource(source);
    await this.audioContext.resume();
  }

  async loadFile(file: File): Promise<void> {
    this.teardownSource();
    if (!this.audioContext) this.audioContext = new AudioContext();
    const audioEl = new Audio();
    audioEl.src = URL.createObjectURL(file);
    audioEl.loop = true;
    this.audioEl = audioEl;
    const source = this.audioContext.createMediaElementSource(audioEl);
    this.attachSource(source);
    source.connect(this.audioContext.destination);
    await this.audioContext.resume();
    await audioEl.play();
  }

  stop(): void {
    this.teardownSource();
    void this.audioContext?.close();
    this.audioContext = null;
  }

  /** Called by a 60 Hz analysis clock and also opportunistically by renderFrame. */
  update(): void {
    if (!this.analyser || !this.dataArray || !this.audioContext) return;
    if (!this.signalReady) {
      this.clearSignal();
      return;
    }

    const now = performance.now() / 1000;
    if (this.lastUpdateAt !== null && now - this.lastUpdateAt < 0.008) return;
    const dt = this.lastUpdateAt === null ? 1 / 60 : Math.min(0.1, Math.max(0.001, now - this.lastUpdateAt));
    this.lastUpdateAt = now;

    this.analyser.getByteFrequencyData(this.dataArray);
    const sampleRate = this.audioContext.sampleRate;
    const hzPerBin = sampleRate / this.analyser.fftSize;
    const n = this.dataArray.length;

    let bassSquares = 0, bassCount = 0;
    let midSquares = 0, midCount = 0;
    let trebleSquares = 0, trebleCount = 0;
    let allSquares = 0;
    let bassFlux = 0, totalFlux = 0;

    for (let i = 1; i < n; i++) {
      const value = this.dataArray[i]! / 255;
      const square = value * value;
      allSquares += square;

      const hz = i * hzPerBin;
      if (hz >= 30 && hz < 160) {
        bassSquares += square; bassCount++;
      } else if (hz >= 160 && hz < 2500) {
        midSquares += square; midCount++;
      } else if (hz >= 2500 && hz < 12000) {
        trebleSquares += square; trebleCount++;
      }

      const previous = this.previousSpectrum?.[i] ?? 0;
      const flux = Math.max(0, value - previous);
      totalFlux += flux;
      if (hz >= 30 && hz < 180) bassFlux += flux;
      if (this.previousSpectrum) this.previousSpectrum[i] = value;
    }

    const rms = Math.sqrt(allSquares / Math.max(1, n - 1));
    const bandRms = (squares: number, count: number): number =>
      Math.sqrt(squares / Math.max(1, count));

    const bassRms = bandRms(bassSquares, bassCount);
    const midRms = bandRms(midSquares, midCount);
    const trebleRms = bandRms(trebleSquares, trebleCount);

    // Lift quiet musical content while retaining a true zero for digital silence.
    const lift = (v: number, gain: number): number =>
      Math.min(1.6, Math.pow(Math.max(0, v - 0.012), 0.72) * gain);

    const levelRaw = Math.min(1.6,
      lift(rms, 3.0) * 0.35 +
      lift(bassRms, 2.6) * 0.25 +
      lift(midRms, 2.8) * 0.25 +
      lift(trebleRms, 2.5) * 0.15
    );
    const bassRaw = lift(bassRms, 3.8);
    const midRaw = lift(midRms, 3.5);
    const trebleRaw = lift(trebleRms, 3.4);

    const smooth = (current: number, target: number, attack: number, release: number): number => {
      const tau = target > current ? attack : release;
      const alpha = 1 - Math.exp(-dt / tau);
      return current + (target - current) * alpha;
    };

    this.smoothedLevel = smooth(this.smoothedLevel, levelRaw, 0.045, 0.22);
    this.smoothedBass = smooth(this.smoothedBass, bassRaw, 0.025, 0.18);
    this.smoothedMid = smooth(this.smoothedMid, midRaw, 0.035, 0.2);
    this.smoothedTreble = smooth(this.smoothedTreble, trebleRaw, 0.018, 0.14);

    const fluxRatio = totalFlux > 0 ? bassFlux / totalFlux : 0;
    const bassRise = bassRaw - this.bassAverage;
    this.bassAverage += (bassRaw - this.bassAverage) * (1 - Math.exp(-dt / 0.65));

    if (now - this.lastKickAt > 0.105 &&
        (bassRise > 0.045 || (bassRaw > 0.18 && fluxRatio > 0.22 && bassRise > 0.018))) {
      this.kickPulse = Math.max(this.kickPulse, 1.45);
      this.lastKickAt = now;
    }
    if (now - this.lastBeatAt > 0.12 &&
        (bassRise > 0.055 || (totalFlux / Math.max(1, n - 1) > 0.008 && levelRaw > 0.12))) {
      this.beatPulse = Math.max(this.beatPulse, 1.15);
      this.triggered = true;
      this.lastBeatAt = now;
    }

    this.kickPulse *= Math.exp(-dt / 0.24);
    this.beatPulse *= Math.exp(-dt / 0.42);
    if (this.kickPulse < 0.01) this.kickPulse = 0;
    if (this.beatPulse < 0.01) this.beatPulse = 0;
  }

  consumeTrigger(): boolean {
    const value = this.triggered;
    this.triggered = false;
    return value;
  }

  private attachSource(source: AudioNode): void {
    this.analyser = this.audioContext!.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.minDecibels = -90;
    this.analyser.maxDecibels = -18;
    this.analyser.smoothingTimeConstant = 0;
    source.connect(this.analyser);

    this.silentSink = this.audioContext!.createGain();
    this.silentSink.gain.value = 0;
    this.analyser.connect(this.silentSink);
    this.silentSink.connect(this.audioContext!.destination);

    this.destinationNode = this.audioContext!.createMediaStreamDestination();
    source.connect(this.destinationNode);
    this.sourceNode = source;
    this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);
    this.previousSpectrum = new Float32Array(this.analyser.frequencyBinCount);

    // Keep analysis alive at a stable cadence even when high-resolution canvas
    // recording reduces the visual render frame rate.
    this.analysisTimer = window.setInterval(() => this.update(), 1000 / 60);
  }

  private clearSignal(): void {
    this.smoothedLevel = 0;
    this.smoothedBass = 0;
    this.smoothedMid = 0;
    this.smoothedTreble = 0;
    this.bassAverage = 0;
    this.kickPulse = 0;
    this.beatPulse = 0;
    this.triggered = false;
    this.lastUpdateAt = null;
    this.lastKickAt = -Infinity;
    this.lastBeatAt = -Infinity;
    this.previousSpectrum?.fill(0);
  }

  private teardownSource(): void {
    if (this.analysisTimer !== null) {
      window.clearInterval(this.analysisTimer);
      this.analysisTimer = null;
    }
    for (const track of this.micStream?.getTracks() ?? []) track.stop();
    this.micStream = null;
    if (this.audioEl) {
      this.audioEl.pause();
      URL.revokeObjectURL(this.audioEl.src);
      this.audioEl.src = '';
      this.audioEl = null;
    }
    this.sourceNode?.disconnect();
    this.silentSink?.disconnect();
    this.silentSink = null;
    this.analyser?.disconnect();
    this.clearSignal();
    this.sourceNode = null;
    this.destinationNode = null;
    this.analyser = null;
    this.dataArray = null;
    this.previousSpectrum = null;
  }
}

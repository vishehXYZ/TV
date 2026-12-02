/**
 * Optional audio-driven "sound energy" signal, from either the microphone
 * or an uploaded music file played back through the browser. Rather than
 * plumbing a second energy source through every mode, the continuous level
 * is blended (via max, so it only ever boosts, never fights the movement
 * signal) directly into PoseState.energy each frame in main.ts — every mode
 * that already reacts to movement energy becomes sound-reactive too, with
 * no per-mode changes. Separate low/mid/high frequency bands and a punchy
 * bass "kick" detector are also exposed for modes (like Mandala) that want
 * genuine multi-dimensional music-visualizer reactivity rather than one
 * flat number — bass driving pulses, mids driving movement, treble driving
 * sparkle/detail, much closer to a real media-player visualizer.
 */
export class AudioReactor {
  reactionEnabled=true;
  musicOnly=false;
  get contextState():AudioContextState|'none'{return this.audioContext?.state??'none';}
  private get signalReady():boolean{return this.isActive&&this.audioContext?.state==='running'&&!this.audioEl?.paused&&!this.audioEl?.ended;}
  get motionEnergy():number{
    if(!this.reactionEnabled)return 0;
    const base=Math.max(this.level,this.kick*.8);
    // Music-only is an intentional performance mode: audio, not body tracking, must drive the
    // visual system decisively. Boost here so every mode using PoseState.energy benefits equally.
    return this.musicOnly?Math.min(3.0,base*3.2):base;
  }
  get visualLevel():number{return this.motionEnergy;}
  private silentSink:GainNode|null=null;
  private clearSignal():void{
    this.smoothedLevel=this.rollingAverage=this.pulseLevel=this.smoothedBass=this.smoothedMid=this.smoothedTreble=this.bassKick=this.bassRollingAverage=0;
    this.triggered=false;this.lastUpdateAt=null;this.lastTriggerAt=this.lastKickAt=-Infinity;
  }
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private dataArray: Uint8Array<ArrayBuffer> | null = null;
  private micStream: MediaStream | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private sourceNode: AudioNode | null = null;
  /** Parallel tap of whichever source (mic or uploaded file) is active, so a separate consumer
   * (the recorder) can grab a real MediaStream of the audio without disturbing the analyser or
   * speaker routing. */
  private destinationNode: MediaStreamAudioDestinationNode | null = null;
  private smoothedLevel = 0;
  private rollingAverage = 0;
  private lastTriggerAt = 0;
  private lastUpdateAt: number | null = null;
  private triggered = false;
  /** Spikes to a guaranteed-strong value on each detected beat/onset and decays over roughly a second — this is
   * what actually makes a beat *felt*: a single-frame energy spike is gone before most modes' own smoothing
   * or the next render even shows it, so this sustains long enough to visibly register. */
  private pulseLevel = 0;
  /** A small digital-noise floor; real music detail below the old 0.02 floor should still register. */
  private readonly noiseFloor = 0.008;
  /** Time-based smoothing keeps the analyser response consistent at preview and recording frame rates. */
  private readonly levelSmoothingRate = 18;
  private readonly bassSmoothingRate = 24;
  private readonly midSmoothingRate = 18;
  private readonly trebleSmoothingRate = 15;

  // Separate low/mid/high frequency bands — this is what lets a visualizer respond differently to
  // bass (kick/pulse), mids (melody/movement), and treble (sparkle/detail) instead of one flat number.
  private smoothedBass = 0;
  private smoothedMid = 0;
  private smoothedTreble = 0;
  /** Fast-decaying, punchy spike on bass hits specifically — a "kick" for beat-synced pops, distinct
   * from the general onset trigger which reacts to the whole spectrum. */
  private bassKick = 0;
  private bassRollingAverage = 0;
  private lastKickAt = 0;

  get isActive(): boolean {
    return this.analyser !== null;
  }

  get source(): 'mic' | 'music' | 'none' {
    if (!this.isActive) return 'none';
    return this.audioEl ? 'music' : 'mic';
  }

  /** Real MediaStream carrying whichever audio (mic or uploaded music) is currently active — for
   * feeding into MediaRecorder alongside the canvas video track. Null when no audio source is active. */
  get audioStream(): MediaStream | null {
    return this.destinationNode?.stream ?? null;
  }

  /** Smoothed 0..1+ sound level (already includes the sustained beat pulse), comparable in scale to PoseState.energy. */
  get level(): number {
    return this.signalReady?Math.max(this.smoothedLevel, this.pulseLevel):0;
  }

  /** Smoothed low-frequency band level, 0..1+. */
  get bass(): number {
    return this.signalReady?this.smoothedBass*(this.musicOnly?2.4:1):0;
  }

  /** Smoothed mid-frequency band level, 0..1+. */
  get mid(): number {
    return this.signalReady?this.smoothedMid*(this.musicOnly?2.4:1):0;
  }

  /** Smoothed high-frequency band level, 0..1+. */
  get treble(): number {
    return this.signalReady?this.smoothedTreble*(this.musicOnly?2.4:1):0;
  }

  /** Fast, punchy 0..1.4ish spike specifically on bass hits — decays in a few hundred ms, for visible beat-synced pops. */
  get kick(): number {
    return this.signalReady?this.bassKick*(this.musicOnly?1.8:1):0;
  }

  /** True for exactly one read right after a beat/onset is detected — consumes itself, so call once per frame. */
  consumeTrigger(): boolean {
    const t = this.triggered;
    this.triggered = false;
    return t;
  }

  /** Whether an uploaded music file (not mic) is loaded, so play/pause/seek transport controls apply. */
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

  /** Pauses playback in place — analysis/visuals keep running off whatever the last analyser frame was
   * (silence reads as near-zero energy), the loaded file stays ready to resume with no re-upload needed. */
  pause(): void {
    this.audioEl?.pause();
    this.clearSignal();
  }

  resume(): void {
    void this.audioContext?.resume();
    void this.audioEl?.play();
  }

  /** Jumps playback by `deltaSeconds` (negative = back), clamped to the track's bounds. */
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

  /** Loads and plays an uploaded audio file through the speakers, analyzing it the same way as the mic. */
  async loadFile(file: File): Promise<void> {
    this.teardownSource();
    if (!this.audioContext) this.audioContext = new AudioContext();
    const audioEl = new Audio();
    audioEl.src = URL.createObjectURL(file);
    audioEl.loop = true;
    this.audioEl = audioEl;
    const source = this.audioContext.createMediaElementSource(audioEl);
    this.attachSource(source);
    // Route to speakers too (createMediaElementSource silences default playback otherwise) so the performer hears it.
    source.connect(this.audioContext.destination);
    await this.audioContext.resume();
    await audioEl.play();
  }

  stop(): void {
    this.teardownSource();
    void this.audioContext?.close();
    this.audioContext = null;
  }

  /** Refreshes the cached level, bands, pulse, and trigger from the analyser — call once per render frame. */
  update(): void {
    if (!this.analyser || !this.dataArray) return;
    if(!this.signalReady){this.clearSignal();return;}
    const now = performance.now() / 1000;
    const dt = this.lastUpdateAt !== null ? Math.min(now - this.lastUpdateAt, 0.2) : 1 / 60;
    this.lastUpdateAt = now;

    this.analyser.getByteFrequencyData(this.dataArray);
    const n = this.dataArray.length;
    let sum = 0;
    let squareSum = 0;
    // Frequency bins are linear in Hz. Keep the same band boundaries at every FFT size.
    const bassEnd = Math.max(1, Math.floor(n * 0.12));
    const midEnd = Math.max(bassEnd + 1, Math.floor(n * 0.5));
    let bassSum = 0, bassSquareSum = 0;
    let midSum = 0, midSquareSum = 0;
    let trebleSum = 0, trebleSquareSum = 0;
    for (let i = 0; i < n; i++) {
      const v = this.dataArray[i]! / 255;
      const sq = v * v;
      sum += v; squareSum += sq;
      if (i < bassEnd) { bassSum += v; bassSquareSum += sq; }
      else if (i < midEnd) { midSum += v; midSquareSum += sq; }
      else { trebleSum += v; trebleSquareSum += sq; }
    }
    const avg = sum / n;
    // RMS preserves short, strong spectral peaks (kick, snare, consonants) that a plain
    // arithmetic mean dilutes across hundreds of mostly quiet frequency bins.
    const rms = Math.sqrt(squareSum / n);
    const bassAvg = bassSum / bassEnd;
    const bassRms = Math.sqrt(bassSquareSum / bassEnd);
    const midCount = midEnd - bassEnd;
    const midAvg = midSum / midCount;
    const midRms = Math.sqrt(midSquareSum / midCount);
    const trebleCount = n - midEnd;
    const trebleAvg = trebleSum / trebleCount;
    const trebleRms = Math.sqrt(trebleSquareSum / trebleCount);

    // Blend mean energy with RMS so both sustained musical content and sharp transients register.
    // The gentle power curve lifts quieter passages without turning digital silence into motion.
    const lift = (v: number, gain: number): number =>
      Math.min(2.2, Math.pow(Math.max(0, v - this.noiseFloor), 0.82) * gain);
    const raw = Math.max(lift(avg, 5.0), lift(rms, 3.8));
    const levelAlpha = 1 - Math.exp(-this.levelSmoothingRate * dt);
    const bassAlpha = 1 - Math.exp(-this.bassSmoothingRate * dt);
    const midAlpha = 1 - Math.exp(-this.midSmoothingRate * dt);
    const trebleAlpha = 1 - Math.exp(-this.trebleSmoothingRate * dt);
    this.smoothedLevel += (raw - this.smoothedLevel) * levelAlpha;

    const bassRaw = Math.max(lift(bassAvg, 5.5), lift(bassRms, 4.2));
    const midRaw = Math.max(lift(midAvg, 5.0), lift(midRms, 3.8));
    const trebleRaw = Math.max(lift(trebleAvg, 4.7), lift(trebleRms, 3.6));
    this.smoothedBass += (bassRaw - this.smoothedBass) * bassAlpha;
    this.smoothedMid += (midRaw - this.smoothedMid) * midAlpha;
    this.smoothedTreble += (trebleRaw - this.smoothedTreble) * trebleAlpha;

    // Onset/beat detection: a slow-following rolling average of the level, and a trigger fires whenever
    // the instantaneous level spikes well above it — catches percussive hits/beats rather than just loud sections.
    this.rollingAverage += (this.smoothedLevel - this.rollingAverage) * (1 - Math.exp(-3.1 * dt));
    if (this.smoothedLevel > this.rollingAverage * 1.28 + 0.035 && now - this.lastTriggerAt > 0.12) {
      this.triggered = true;
      this.lastTriggerAt = now;
      this.pulseLevel = 1.8;
    }
    // Frame-rate-independent decay — reaches near-zero in roughly a second, long enough to actually be seen.
    this.pulseLevel *= Math.pow(0.02, dt);

    // Bass-specific kick detector — punchier and faster-decaying than the general pulse, tuned to catch
    // kick drums/bass hits specifically for beat-synced visual pops (the core of a "dancing" visualizer).
    this.bassRollingAverage += (this.smoothedBass - this.bassRollingAverage) * (1 - Math.exp(-2.45 * dt));
    if (this.smoothedBass > this.bassRollingAverage * 1.2 + 0.03 && now - this.lastKickAt > 0.10) {
      this.bassKick = 1.4;
      this.lastKickAt = now;
    }
    this.bassKick *= Math.pow(0.015, dt);
  }

  private attachSource(source: AudioNode): void {
    this.analyser = this.audioContext!.createAnalyser();
    // Keep the original FFT resolution: a larger FFT did not make the signal stronger and
    // can smear transients. All temporal smoothing is handled below using elapsed time.
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.15;
    source.connect(this.analyser);
    this.silentSink=this.audioContext!.createGain();this.silentSink.gain.value=0;
    this.analyser.connect(this.silentSink);this.silentSink.connect(this.audioContext!.destination);
    this.destinationNode = this.audioContext!.createMediaStreamDestination();
    source.connect(this.destinationNode);
    this.sourceNode = source;
    this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);
  }

  private teardownSource(): void {
    for (const track of this.micStream?.getTracks() ?? []) track.stop();
    this.micStream = null;
    if (this.audioEl) {
      this.audioEl.pause();
      URL.revokeObjectURL(this.audioEl.src);
      this.audioEl.src = '';
      this.audioEl = null;
    }
    this.sourceNode?.disconnect();
    this.silentSink?.disconnect();this.silentSink=null;this.analyser?.disconnect();
    this.clearSignal();
    this.sourceNode = null;
    this.destinationNode = null;
    this.analyser = null;
    this.dataArray = null;
    this.smoothedLevel = 0;
    this.rollingAverage = 0;
    this.pulseLevel = 0;
    this.smoothedBass = 0;
    this.smoothedMid = 0;
    this.smoothedTreble = 0;
    this.bassKick = 0;
    this.bassRollingAverage = 0;
    this.lastUpdateAt = null;
  }
}

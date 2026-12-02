import { PoseState } from './PoseState';
import type { AudioFeatures } from './AudioReactor';

function combinedAudioEnergy(audio: AudioFeatures): number {
  // Any one strong musical component can move a mode: overall loudness, bass,
  // melody, treble/percussion transients or a detected beat.
  return Math.max(
    audio.level,
    audio.bass * 0.9,
    audio.mid * 0.85,
    audio.treble * 0.75,
    audio.kick * 0.95,
    audio.beat * 0.9
  );
}

/** Copy camera tracking plus independent audio features into the visual-only pose. */
export function syncVisualPose(target: PoseState, tracked: PoseState, audio: AudioFeatures, musicOnly = false): void {
  const audioEnergy = combinedAudioEnergy(audio);
  target.audioLevel = Math.max(0, audio.level);
  target.audioBass = Math.max(0, audio.bass);
  target.audioMid = Math.max(0, audio.mid);
  target.audioTreble = Math.max(0, audio.treble);
  target.audioKick = Math.max(0, audio.kick);
  target.audioBeat = Math.max(0, audio.beat);

  if (musicOnly) {
    target.hasDetection = false;
    target.landmarks = [];
    target.velocities = new Float32Array(0);
    target.segmentationMask = null;
    target.energy = audioEnergy;
    return;
  }

  Object.assign(target, tracked);
  target.audioLevel = Math.max(0, audio.level);
  target.audioBass = Math.max(0, audio.bass);
  target.audioMid = Math.max(0, audio.mid);
  target.audioTreble = Math.max(0, audio.treble);
  target.audioKick = Math.max(0, audio.kick);
  target.audioBeat = Math.max(0, audio.beat);
  target.energy = Math.max(tracked.hasDetection ? tracked.energy : 0, audioEnergy);
}

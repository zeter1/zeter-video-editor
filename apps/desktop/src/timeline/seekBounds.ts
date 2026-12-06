import type { Sequence } from "../generated/ipc";

export const RULER_STEP_US = 5_000_000;
const MIN_TIMELINE_DURATION_US = 30_000_000;

export function sequenceContentEndUs(sequence: Sequence): number {
  let end = 0;
  for (const segment of sequence.subtitle_segments) end = Math.max(end, segment.end);
  for (const marker of sequence.markers) {
    end = Math.max(end, marker.time);
  }
  for (const track of sequence.tracks) {
    for (const clip of track.clips) {
      end = Math.max(end, clip.timeline_end);
    }
  }
  return end;
}

export function timelineEndUs(sequence: Sequence, playheadTimeUs: number): number {
  return Math.max(MIN_TIMELINE_DURATION_US, sequenceContentEndUs(sequence), playheadTimeUs) + RULER_STEP_US;
}

export function timelineSeekLimitUs(sequence: Sequence): number {
  return Math.max(MIN_TIMELINE_DURATION_US, sequenceContentEndUs(sequence)) + RULER_STEP_US;
}

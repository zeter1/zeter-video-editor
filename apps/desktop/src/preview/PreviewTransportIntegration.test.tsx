import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Sequence } from "../generated/ipc";
import { PreviewPlayer } from "./PreviewPlayer";

const baseSequence = {
  id: "sequence-1",
  name: "Main",
  width: 1920,
  height: 1080,
  fps: 30,
  tracks: [],
  markers: [],
  subtitle_segments: [],
  subtitle_style: {
    text_style: {
      font_family: "Arial",
      font_size: 48,
      weight: 400,
      alignment: "Center",
      color: "#FFFFFF",
      stroke_color: "#000000",
      stroke_width: 0,
      shadow: false,
      background: null,
      opacity: 1,
    },
    active_word_color: null,
  },
} as Sequence;

function withImageClip(start: number, end: number): Sequence {
  return {
    ...baseSequence,
    tracks: [{
      id: "track-1",
      name: "Video",
      kind: "Video",
      hidden: false,
      muted: false,
      locked: false,
      clips: [{
        id: "image-1",
        kind: "Image",
        media_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        source_in: 0,
        source_out: end - start,
        timeline_start: start,
        timeline_end: end,
        speed: 1,
      } as Sequence["tracks"][number]["clips"][number]],
    }],
  };
}

describe("PreviewPlayer continuous transport", () => {
  let nextId = 0;
  let pending = new Map<number, FrameRequestCallback>();

  function flushFrame(timestamp: number): void {
    const scheduled = [...pending.values()];
    pending.clear();
    act(() => {
      for (const callback of scheduled) callback(timestamp);
    });
  }

  beforeEach(() => {
    nextId = 0;
    pending = new Map();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      pending.set(++nextId, callback);
      return nextId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { pending.delete(id); });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retires an already queued transport callback after an external timecode seek", () => {
    const onSeek = vi.fn();
    const sequence = withImageClip(1_000_000, 4_000_000);
    const props = { sequence, media: [], selectedClip: null, selectedTrackId: null,
      onSeek, onCommit: vi.fn() };
    const { rerender } = render(<PreviewPlayer {...props} playheadTimeUs={0} timecodeSeekSerial={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    flushFrame(1000);
    const stale = [...pending.values()][0];
    expect(stale).toBeDefined();
    rerender(<PreviewPlayer {...props} playheadTimeUs={2_500_000} timecodeSeekSerial={1} />);
    onSeek.mockClear();
    act(() => stale(1250));
    expect(onSeek).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Таймкод предпросмотра" }) as HTMLInputElement).value).toBe("00:00:02:15");
  });

  it("starts playback from an empty gap before an image clip, without editing the project", () => {
    const onSeek = vi.fn();
    const onCommit = vi.fn();
    const sequence = withImageClip(1_000_000, 2_000_000);
    render(<PreviewPlayer
      sequence={sequence}
      media={[]}
      selectedClip={null}
      selectedTrackId={null}
      playheadTimeUs={0}
      onSeek={onSeek}
      onCommit={onCommit}
    />);

    const play = screen.getByRole("button", { name: "Воспроизвести" });
    expect((play as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(play);
    flushFrame(1000);
    flushFrame(1050);
    expect(onSeek).toHaveBeenLastCalledWith(50_000);
    expect(screen.getByRole("button", { name: "Пауза" })).toBeTruthy();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("advances while showing a still and pauses at the real sequence end", () => {
    const onSeek = vi.fn();
    const clip = withImageClip(0, 50_000);
    const media = [{
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      absolute_path: "D:\\Private\\still.jpg",
      project_relative_path: null,
      file_size: 1000,
      duration: null,
      width: 1920,
      height: 1080,
    }];
    render(<PreviewPlayer
      sequence={clip}
      media={media}
      selectedClip={null}
      selectedTrackId={null}
      playheadTimeUs={0}
      onSeek={onSeek}
      onCommit={vi.fn()}
    />);
    expect(screen.getByAltText("Кадр изображения")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    flushFrame(1000);
    flushFrame(1100);
    expect(onSeek).toHaveBeenLastCalledWith(50_000);
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
    expect(pending.size).toBe(0);
  });


  it("applies embedded video audio envelopes and both mute controls without editing", () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const onCommit = vi.fn();
    const videoClip = {
      id: "video-with-sound", kind: "Video",
      media_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      source_in: 0, source_out: 2_000_000, timeline_start: 0,
      timeline_end: 2_000_000, speed: 1,
      audio: { volume: 0.6, gain_db: 0, muted: false, fade_in: 1_000_000, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const videoTrack = {
      id: "video-track", kind: "Video", hidden: false, muted: false, locked: false,
      clips: [videoClip],
    } as Sequence["tracks"][number];
    const media = [{ id: videoClip.media_id }] as import("../generated/ipc").MediaRef[];
    const props = {
      media, selectedClip: null, selectedTrackId: null,
      onSeek: vi.fn(), onCommit,
    };
    const { rerender, container } = render(
      <PreviewPlayer {...props} sequence={{ ...baseSequence, tracks: [videoTrack] }} playheadTimeUs={500_000} />,
    );
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    expect(video).toBeTruthy();
    expect(video.muted).toBe(false);
    expect(video.volume).toBeCloseTo(0.3);

    rerender(<PreviewPlayer {...props} sequence={{ ...baseSequence, tracks: [videoTrack] }} playheadTimeUs={1_000_000} />);
    expect(container.querySelector("video.preview-media")).toBe(video);
    expect(video.volume).toBeCloseTo(0.6);

    rerender(<PreviewPlayer {...props} sequence={{ ...baseSequence, tracks: [{ ...videoTrack, muted: true }] }} playheadTimeUs={1_000_000} />);
    expect(video.muted).toBe(true);
    expect(video.isConnected).toBe(true);
    rerender(<PreviewPlayer {...props} sequence={{ ...baseSequence, tracks: [{ ...videoTrack, clips: [{ ...videoClip, audio: { ...videoClip.audio, muted: true } }] }] }} playheadTimeUs={1_000_000} />);
    expect(video.muted).toBe(true);
    rerender(<PreviewPlayer {...props} sequence={{ ...baseSequence, tracks: [videoTrack] }} playheadTimeUs={1_000_000} />);
    expect(video.muted).toBe(false);
    expect(onCommit).not.toHaveBeenCalled();
  });


  it("scales native video seek thresholds by 2x speed while playing and paused", () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const clip = {
      id: "video-speed-drift", kind: "Video", media_id: mediaId,
      source_in: 1_000_000, source_out: 5_000_000,
      timeline_start: 0, timeline_end: 2_000_000, speed: 2,
      audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const sequence = {
      ...baseSequence,
      tracks: [{ id: "video-track", kind: "Video", hidden: false, muted: false, clips: [clip] }],
    } as Sequence;
    const props = {
      sequence, media: [{ id: mediaId }] as import("../generated/ipc").MediaRef[],
      selectedClip: null, selectedTrackId: null, onSeek: vi.fn(), onCommit: vi.fn(),
    };
    const { container, rerender } = render(<PreviewPlayer {...props} playheadTimeUs={1_000_000} />);
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    expect(video.currentTime).toBeCloseTo(3); // source_in=1s + 1s*2x
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));

    // 150ms SOURCE = 75ms timeline: safe decoder jitter, not a seek.
    video.currentTime = 3.15;
    rerender(<PreviewPlayer {...props} playheadTimeUs={1_000_001} />);
    expect(video.currentTime).toBeCloseTo(3.15);

    // 260ms SOURCE = 130ms timeline: past the 120ms playing budget.
    video.currentTime = 3.26;
    rerender(<PreviewPlayer {...props} playheadTimeUs={1_000_002} />);
    expect(video.currentTime).toBeCloseTo(3.000004, 5);

    fireEvent.click(screen.getByRole("button", { name: "Пауза" }));
    // The 1ms paused timeline budget equals 2ms on a 2x SOURCE clock.
    video.currentTime = 3.0015;
    rerender(<PreviewPlayer {...props} playheadTimeUs={1_000_003} />);
    expect(video.currentTime).toBeCloseTo(3.0015);
    video.currentTime = 3.004;
    rerender(<PreviewPlayer {...props} playheadTimeUs={1_000_004} />);
    expect(video.currentTime).toBeCloseTo(3.000008, 5);
    expect(props.onCommit).not.toHaveBeenCalled();
  });

  it("Stop during playback rewinds the transient transport without committing an edit", () => {
    const onSeek = vi.fn();
    const onCommit = vi.fn();
    render(<PreviewPlayer
      sequence={withImageClip(0, 2_000_000)}
      media={[]}
      selectedClip={null}
      selectedTrackId={null}
      playheadTimeUs={500_000}
      onSeek={onSeek}
      onCommit={onCommit}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    expect(screen.getByRole("button", { name: "Пауза" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Остановить и вернуться к началу" }));
    expect(onSeek).toHaveBeenLastCalledWith(0);
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
    expect(pending.size).toBe(0);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("Stop also rewinds a paused preview so the next Play begins at the start", () => {
    const onSeek = vi.fn();
    const { rerender } = render(<PreviewPlayer
      sequence={withImageClip(0, 2_000_000)}
      media={[]}
      selectedClip={null}
      selectedTrackId={null}
      playheadTimeUs={1_500_000}
      onSeek={onSeek}
      onCommit={vi.fn()}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Остановить и вернуться к началу" }));
    expect(onSeek).toHaveBeenLastCalledWith(0);
    rerender(<PreviewPlayer
      sequence={withImageClip(0, 2_000_000)}
      media={[]}
      selectedClip={null}
      selectedTrackId={null}
      playheadTimeUs={0}
      onSeek={onSeek}
      onCommit={vi.fn()}
    />);
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    flushFrame(1_000);
    flushFrame(1_050);
    expect(onSeek).toHaveBeenLastCalledWith(50_000);
  });

  it("does not skip to EOF after a scrub, and accepts only the current native ended", () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const clip = {
      id: "video-ended", kind: "Video", media_id: mediaId, source_in: 0,
      source_out: 2_000_000, timeline_start: 0, timeline_end: 2_000_000,
      speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const sequence = { ...baseSequence, tracks: [
      { id: "video-track", kind: "Video", hidden: false, muted: false, clips: [clip] },
    ] } as Sequence;
    const onSeek = vi.fn(), onCommit = vi.fn();
    const props = {
      sequence, media: [{ id: mediaId }] as import("../generated/ipc").MediaRef[],
      selectedClip: null, selectedTrackId: null, onSeek, onCommit,
    };
    const { container, rerender } = render(<PreviewPlayer {...props} playheadTimeUs={500_000} />);
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    video.currentTime = 2; // stale EOF of old decoder position
    fireEvent.ended(video);
    expect(onSeek).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Пауза" })).toBeTruthy();

    rerender(<PreviewPlayer {...props} playheadTimeUs={1_950_000} />);
    video.currentTime = 2;
    fireEvent.ended(video);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenLastCalledWith(2_000_000);
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
    fireEvent.ended(video); // duplicate after playback stopped
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("ignores interrupted video play but reports real unsupported decoder errors", async () => {
    const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    nativePlay.mockRejectedValueOnce(new DOMException("Seek interrupted play", "AbortError"));
    nativePlay.mockRejectedValueOnce(new DOMException("Unsupported media", "NotSupportedError"));
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const clip = {
      id: "video-abort", kind: "Video", media_id: mediaId,
      timeline_start: 0, timeline_end: 2_000_000, source_in: 0, source_out: 2_000_000,
      speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const sequence = {
      ...baseSequence,
      tracks: [{ id: "video-track", kind: "Video", hidden: false, muted: false, clips: [clip] }],
    } as Sequence;
    const onCommit = vi.fn();
    const { container } = render(<PreviewPlayer
      sequence={sequence}
      media={[{ id: mediaId }] as import("../generated/ipc").MediaRef[]}
      selectedClip={null} selectedTrackId={null}
      playheadTimeUs={500_000} onSeek={vi.fn()} onCommit={onCommit}
    />);
    expect(container.querySelector("video.preview-media")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Пауза" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Пауза" }));
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("alert").textContent).toContain("Не удалось запустить видео");
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
    expect(nativePlay).toHaveBeenCalledTimes(2);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("retries a native unsolicited video pause during Play but never after user Pause", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const videoClip = {
      id: "spontaneous-pause-video", kind: "Video", media_id: mediaId,
      source_in: 0, source_out: 2_000_000, timeline_start: 0, timeline_end: 2_000_000,
      speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const sequence = {
      ...baseSequence, tracks: [{
        id: "video-track", kind: "Video", hidden: false, muted: false, clips: [videoClip],
      }],
    } as Sequence;
    const { container } = render(<PreviewPlayer
      sequence={sequence} media={[{ id: mediaId }] as import("../generated/ipc").MediaRef[]}
      selectedClip={null} selectedTrackId={null} playheadTimeUs={0}
      onSeek={vi.fn()} onCommit={vi.fn()}
    />);
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    Object.defineProperty(video, "readyState", {
      configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA,
    });
    const plays = () => play.mock.instances.filter((node) => node === video).length;
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    await act(async () => { await Promise.resolve(); });
    expect(plays()).toBe(1);

    // WebView2 can emit native 'pause' after play() resolves with no JS pause() call.
    fireEvent.pause(video);
    await act(async () => { await Promise.resolve(); });
    expect(plays()).toBe(2);
    expect(screen.getByRole("button", { name: "Пауза" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Пауза" }));
    const beforeIntentionalPause = plays();
    fireEvent.pause(video);
    await act(async () => { await Promise.resolve(); });
    expect(plays()).toBe(beforeIntentionalPause);
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
  });
  it("resumes desired Play after a native pre-play pause once media bytes become ready", async () => {
    const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const clip = {
      id: "preplay-stall-video", kind: "Video", media_id: mediaId,
      source_in: 0, source_out: 2_000_000, timeline_start: 0, timeline_end: 2_000_000,
      speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const sequence = {
      ...baseSequence, tracks: [{ id: "v", kind: "Video", hidden: false, muted: false, clips: [clip] }],
    } as Sequence;
    const { container } = render(<PreviewPlayer
      sequence={sequence} media={[{ id: mediaId }] as import("../generated/ipc").MediaRef[]}
      selectedClip={null} selectedTrackId={null} playheadTimeUs={0}
      onSeek={vi.fn()} onCommit={vi.fn()}
    />);
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    let readyState: number = HTMLMediaElement.HAVE_NOTHING;
    Object.defineProperty(video, "readyState", { configurable: true, get: () => readyState });
    Object.defineProperty(video, "paused", { configurable: true, value: true });
    const plays = () => nativePlay.mock.instances.filter((node) => node === video).length;

    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    await act(async () => { await Promise.resolve(); });
    expect(plays()).toBe(1);
    // Real WebView2 may emit pause while all pending 206 requests are blocked.
    fireEvent.waiting(video);
    fireEvent.pause(video);
    expect(plays()).toBe(1); // Never spin retries without decoded bytes.
    expect(screen.getByRole("button", { name: "Пауза" })).toBeTruthy();

    readyState = HTMLMediaElement.HAVE_FUTURE_DATA;
    fireEvent.canPlay(video);
    await act(async () => { await Promise.resolve(); });
    expect(plays()).toBe(2); // Restore requested Play without another user click.

    fireEvent.click(screen.getByRole("button", { name: "Пауза" }));
    fireEvent.canPlay(video);
    expect(plays()).toBe(2); // User's explicit Pause must win over late native events.
  });

  it("pauses standalone audio until video starts and during video buffering or seeking", () => {
    const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const nativePause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const videoClip = {
      id: "video-clock", kind: "Video", media_id: mediaId,
      source_in: 0, source_out: 1_000_000, timeline_start: 0, timeline_end: 1_000_000,
      speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const audioClip = {
      ...videoClip, id: "audio-clock", kind: "Audio", source_out: 2_000_000,
      timeline_end: 2_000_000,
    } as Sequence["tracks"][number]["clips"][number];
    const sequence = {
      ...baseSequence,
      tracks: [
        { id: "video-track", kind: "Video", hidden: false, muted: false, clips: [videoClip] },
        { id: "audio-track", kind: "Audio", hidden: false, muted: false, clips: [audioClip] },
      ],
    } as Sequence;
    const props = {
      sequence, media: [{ id: mediaId }] as import("../generated/ipc").MediaRef[],
      selectedClip: null, selectedTrackId: null, onSeek: vi.fn(), onCommit: vi.fn(),
    };
    const { rerender, container } = render(<PreviewPlayer {...props} playheadTimeUs={500_000} />);
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    const audio = screen.getByTestId("preview-audio-audio-clock") as HTMLAudioElement;
    const audioPlays = () => nativePlay.mock.instances.filter((element) => element === audio).length;
    const audioPauses = () => nativePause.mock.instances.filter((element) => element === audio).length;
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(audio, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
    fireEvent.loadedMetadata(audio);
    fireEvent.seeked(audio);

    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    expect(audioPlays()).toBe(0); // An unbuffered video has not started its clock.
    fireEvent.playing(video);
    expect(audioPlays()).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Пауза" }));
    const pausedAudioCount = audioPauses();
    expect(pausedAudioCount).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    expect(audioPlays()).toBe(1); // Old decoder readiness must not leak into restart.
    fireEvent.playing(video);
    expect(audioPlays()).toBe(2);
    const beforeWaiting = audioPauses();
    fireEvent.waiting(video);
    expect(audioPauses()).toBeGreaterThan(beforeWaiting);
    expect(audioPlays()).toBe(2);

    fireEvent.playing(video);
    expect(audioPlays()).toBe(3);
    const beforeSeeking = audioPauses();
    fireEvent.seeking(video);
    expect(audioPauses()).toBeGreaterThan(beforeSeeking);
    fireEvent.seeked(video);
    expect(audioPlays()).toBe(4);

    // Audio-only gap resumes from the common playhead, even if prior video stalled.
    fireEvent.waiting(video);
    rerender(<PreviewPlayer {...props} playheadTimeUs={1_200_000} />);
    expect(container.querySelector("video.preview-media")).toBeNull();
    expect(audioPlays()).toBe(4); // Gap still requires the audio's own new seek.
    fireEvent.seeked(audio);
    expect(audioPlays()).toBe(5);
    expect(props.onCommit).not.toHaveBeenCalled();
  });

  it("pauses the live preview clock for frame stepping and clamps to sequence boundaries", () => {
    const onSeek = vi.fn();
    const onCommit = vi.fn();
    const sequence = withImageClip(0, 1_000_000);
    const props = { sequence, media: [], selectedClip: null, selectedTrackId: null, onSeek, onCommit };
    const { rerender } = render(<PreviewPlayer {...props} playheadTimeUs={500_000} />);

    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    expect(pending.size).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Следующий кадр" }));
    expect(onSeek).toHaveBeenLastCalledWith(533_333);
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
    expect(pending.size).toBe(0);
    flushFrame(1_000);
    expect(onSeek).toHaveBeenCalledTimes(1);

    rerender(<PreviewPlayer {...props} playheadTimeUs={990_000} />);
    fireEvent.click(screen.getByRole("button", { name: "Следующий кадр" }));
    expect(onSeek).toHaveBeenLastCalledWith(1_000_000);
    rerender(<PreviewPlayer {...props} playheadTimeUs={10_000} />);
    fireEvent.click(screen.getByRole("button", { name: "Предыдущий кадр" }));
    expect(onSeek).toHaveBeenLastCalledWith(0);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("uses the timeline frame grid for Preview buttons at fractional FPS without editing", () => {
    const fps = 30_000 / 1_001;
    const sequence = { ...withImageClip(0, 600_000_000), fps };
    const onSeek = vi.fn(), onCommit = vi.fn();
    const props = { sequence, media: [], selectedClip: null, selectedTrackId: null, onSeek, onCommit };
    const frameIndex = 10_000;
    const playhead = Math.round(frameIndex / fps * 1_000_000);
    const { rerender } = render(<PreviewPlayer {...props} playheadTimeUs={playhead} />);
    fireEvent.click(screen.getByRole("button", { name: "Следующий кадр" }));
    const next = Math.round((frameIndex + 1) / fps * 1_000_000);
    expect(onSeek).toHaveBeenLastCalledWith(next);
    rerender(<PreviewPlayer {...props} playheadTimeUs={next} />);
    fireEvent.click(screen.getByRole("button", { name: "Предыдущий кадр" }));
    expect(onSeek).toHaveBeenLastCalledWith(playhead);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("pauses native video and standalone audio decoders when stepping a frame", () => {
    const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const nativePause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const videoClip = {
      id: "video-step", kind: "Video", media_id: mediaId, source_in: 0,
      source_out: 1_000_000, timeline_start: 0, timeline_end: 1_000_000, speed: 1,
      audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const audioClip = { ...videoClip, id: "audio-step", kind: "Audio" };
    const sequence = {
      ...baseSequence,
      tracks: [
        { id: "video-track", kind: "Video", hidden: false, muted: false, clips: [videoClip] },
        { id: "audio-track", kind: "Audio", hidden: false, muted: false, clips: [audioClip] },
      ],
    } as Sequence;
    const onSeek = vi.fn();
    const onCommit = vi.fn();
    const { container } = render(<PreviewPlayer
      sequence={sequence}
      media={[{ id: mediaId }] as import("../generated/ipc").MediaRef[]}
      selectedClip={null}
      selectedTrackId={null}
      playheadTimeUs={500_000}
      onSeek={onSeek}
      onCommit={onCommit}
    />);
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    const audio = screen.getByTestId("preview-audio-audio-step") as HTMLAudioElement;
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(audio, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
    fireEvent.loadedMetadata(audio);
    fireEvent.seeked(audio);

    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    fireEvent.playing(video);
    expect(nativePlay.mock.instances).toContain(audio);
    const pausedVideoBefore = nativePause.mock.instances.filter((node) => node === video).length;
    const pausedAudioBefore = nativePause.mock.instances.filter((node) => node === audio).length;
    fireEvent.click(screen.getByRole("button", { name: "Следующий кадр" }));
    expect(nativePause.mock.instances.filter((node) => node === video).length).toBeGreaterThan(pausedVideoBefore);
    expect(nativePause.mock.instances.filter((node) => node === audio).length).toBeGreaterThan(pausedAudioBefore);
    expect(onSeek).toHaveBeenLastCalledWith(533_333);
    expect(screen.getByRole("button", { name: "Воспроизвести" })).toBeTruthy();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("keeps audio paused until an adjacent trimmed video decoder reaches its source in-point", () => {
    const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const nativePause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const firstId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const secondId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const first = {
      id: "first", kind: "Video", media_id: firstId,
      source_in: 0, source_out: 1_000_000, timeline_start: 0, timeline_end: 1_000_000,
      speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const second = {
      ...first, id: "second", media_id: secondId,
      source_in: 4_000_000, source_out: 5_000_000,
      timeline_start: 1_000_000, timeline_end: 2_000_000,
    };
    const audio = { ...first, id: "continuous-audio", kind: "Audio", timeline_end: 2_000_000, source_out: 2_000_000 };
    const sequence = {
      ...baseSequence,
      tracks: [
        { id: "v", kind: "Video", hidden: false, muted: false, clips: [first, second] },
        { id: "a", kind: "Audio", hidden: false, muted: false, clips: [audio] },
      ],
    } as Sequence;
    const props = {
      sequence, media: [{ id: firstId }, { id: secondId }] as import("../generated/ipc").MediaRef[],
      selectedClip: null, selectedTrackId: null, onSeek: vi.fn(), onCommit: vi.fn(),
    };
    const { rerender, container } = render(<PreviewPlayer {...props} playheadTimeUs={500_000} />);
    const firstVideo = container.querySelector("video.preview-media") as HTMLVideoElement;
    const audioNode = screen.getByTestId("preview-audio-continuous-audio") as HTMLAudioElement;
    const plays = () => nativePlay.mock.instances.filter((node) => node === audioNode).length;
    const pauses = () => nativePause.mock.instances.filter((node) => node === audioNode).length;
    Object.defineProperty(firstVideo, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(firstVideo, "paused", { configurable: true, value: false });
    Object.defineProperty(audioNode, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
    fireEvent.loadedMetadata(audioNode);
    fireEvent.seeked(audioNode);
    firstVideo.currentTime = 0.5;
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    fireEvent.playing(firstVideo);
    expect(plays()).toBe(1);
    const pausesBefore = pauses();
    rerender(<PreviewPlayer {...props} playheadTimeUs={1_000_000} />);
    const secondVideo = container.querySelector("video.preview-media") as HTMLVideoElement;
    expect(secondVideo).not.toBe(firstVideo);
    expect(pauses()).toBeGreaterThan(pausesBefore);
    Object.defineProperty(secondVideo, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(secondVideo, "paused", { configurable: true, value: false });
    secondVideo.currentTime = 0;
    fireEvent.playing(secondVideo); // may arrive before seek to source_in=4s
    expect(plays()).toBe(1);
    flushFrame(1_000);
    flushFrame(1_050);
    expect(props.onSeek).not.toHaveBeenCalled();
    fireEvent.loadedMetadata(secondVideo);
    expect(secondVideo.currentTime).toBe(4);
    fireEvent.seeked(secondVideo);
    expect(plays()).toBe(1); // Audio must also complete its own boundary seek.
    fireEvent.seeked(audioNode);
    expect(plays()).toBe(2);
    secondVideo.currentTime = 4.1;
    flushFrame(1_100);
    expect(props.onSeek).toHaveBeenLastCalledWith(1_100_000);
    expect(props.onCommit).not.toHaveBeenCalled();
  });

  it("pauses standalone audio on a live scrub before the browser emits video seeking", () => {
    const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const nativePause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const videoClip = {
      id: "video-scrub", kind: "Video", media_id: mediaId,
      source_in: 0, source_out: 2_000_000, timeline_start: 0, timeline_end: 2_000_000,
      speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
    } as Sequence["tracks"][number]["clips"][number];
    const audioClip = { ...videoClip, id: "audio-scrub", kind: "Audio" };
    const sequence = {
      ...baseSequence,
      tracks: [
        { id: "video-track", kind: "Video", hidden: false, muted: false, clips: [videoClip] },
        { id: "audio-track", kind: "Audio", hidden: false, muted: false, clips: [audioClip] },
      ],
    } as Sequence;
    const props = {
      sequence, media: [{ id: mediaId }] as import("../generated/ipc").MediaRef[],
      selectedClip: null, selectedTrackId: null, onSeek: vi.fn(), onCommit: vi.fn(),
    };
    const { rerender, container } = render(<PreviewPlayer {...props} playheadTimeUs={500_000} />);
    const video = container.querySelector("video.preview-media") as HTMLVideoElement;
    const audio = screen.getByTestId("preview-audio-audio-scrub") as HTMLAudioElement;
    const audioPlays = () => nativePlay.mock.instances.filter((node) => node === audio).length;
    const audioPauses = () => nativePause.mock.instances.filter((node) => node === audio).length;
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(audio, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
    fireEvent.loadedMetadata(audio);
    fireEvent.seeked(audio);
    video.currentTime = 0.5;
    fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
    fireEvent.playing(video);
    expect(audioPlays()).toBe(1);

    // The audio decoder can already be at the new seek position while the
    // video decoder still reports its old frame. Native seeking is async.
    audio.currentTime = 0.8;
    const pausesBeforeScrub = audioPauses();
    rerender(<PreviewPlayer {...props} playheadTimeUs={800_000} />);
    expect(video.currentTime).toBeCloseTo(0.8);
    expect(audioPauses()).toBeGreaterThan(pausesBeforeScrub);
    expect(audioPlays()).toBe(1);

    fireEvent.seeking(video);
    fireEvent.seeked(video);
    expect(audioPlays()).toBe(2);
    expect(props.onCommit).not.toHaveBeenCalled();
  });

  it.each([false, true])("holds standalone audio until a trimmed video frame reaches the compositor (initial buffering: %s)", (initialBuffering) => {
    let cleanupHarness: (() => void) | null = null;
    const previousRequest = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "requestVideoFrameCallback");
    const previousCancel = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "cancelVideoFrameCallback");
    let id = 0;
    const callbacks = new Map<number, VideoFrameRequestCallback>();
    Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
      configurable: true, value: (cb: VideoFrameRequestCallback) => {
        callbacks.set(++id, cb); return id;
      },
    });
    Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", {
      configurable: true, value: (cancelledId: number) => { callbacks.delete(cancelledId); },
    });
    try {
      const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
      const nativePause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const clip = {
        id: "frame-clock", kind: "Video", media_id: mediaId,
        source_in: 4_000_000, source_out: 5_000_000,
        timeline_start: 1_000_000, timeline_end: 2_000_000, speed: 1,
        audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
      } as Sequence["tracks"][number]["clips"][number];
      const sequence = { ...baseSequence, tracks: [
        { id: "v", kind: "Video", hidden: false, muted: false, clips: [clip] },
        { id: "a", kind: "Audio", hidden: false, muted: false,
          clips: [{ ...clip, id: "audio-clock", kind: "Audio",
            source_in: 0, source_out: 3_000_000, timeline_start: 0, timeline_end: 3_000_000 }] },
      ] } as Sequence;
      const onSeek = vi.fn(), onCommit = vi.fn();
      const media = [{ id: mediaId }] as import("../generated/ipc").MediaRef[];
      // Keep onSeek feedback identical to the real transient playback store.
      // A static parent can revoke a valid post-buffer frame as a new scrub.
      let seekExternal: ((timeUs: number) => void) | null = null;
      const ClockHarness = () => {
        const [timeUs, setTimeUs] = useState(1_000_000);
        seekExternal = setTimeUs;
        return <PreviewPlayer sequence={sequence} media={media}
          selectedClip={null} selectedTrackId={null}
          playheadTimeUs={timeUs}
          onSeek={(next) => { onSeek(next); setTimeUs(next); }}
          onCommit={onCommit} />;
      };
      const { container, unmount } = render(<ClockHarness />);
      cleanupHarness = unmount;
      const scrub = (timeUs: number) => act(() => { seekExternal?.(timeUs); });
      const video = container.querySelector("video.preview-media") as HTMLVideoElement;
      const audio = screen.getByTestId("preview-audio-audio-clock") as HTMLAudioElement;
      Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      Object.defineProperty(audio, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
      fireEvent.loadedMetadata(audio);
      fireEvent.seeked(audio);
      video.currentTime = 4;
      const audioPlays = () => nativePlay.mock.instances.filter((node) => node === audio).length;
      let presentedFramesCounter = 0;
      const present = (mediaTime: number, presentedFrames = ++presentedFramesCounter) => {
        const currentCallbacks = [...callbacks.values()];
        callbacks.clear();
        act(() => {
          for (const callback of currentCallbacks)
            callback(1000, { mediaTime, presentedFrames } as VideoFrameCallbackMetadata);
        });
      };
      fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
      fireEvent.playing(video);
      fireEvent.seeked(video);
      expect(audioPlays()).toBe(0);
      expect(callbacks.size).toBe(1);
      expect(pending.size).toBe(0);
      present(0); // Stale frame before native source_in=4s seek.
      expect(onSeek).not.toHaveBeenCalled();
      expect(audioPlays()).toBe(0);
      // The first callback may be delivered after a busy JS thread missed
      // several frames. Never jump over the requested in-point or start WAV
      // from an untrusted frame; seek back to the authoritative playhead.
      if (initialBuffering) {
        fireEvent.waiting(video);
        video.currentTime = 4.5;
        present(4.5); // Queued during waiting: no corrective seek or audio release.
        expect(video.currentTime).toBeCloseTo(4.5);
        expect(audioPlays()).toBe(0);
        fireEvent.playing(video);
      }
      video.currentTime = 4.6;
      present(4.6);
      expect(video.currentTime).toBeCloseTo(4);
      if (initialBuffering) {
        // jsdom does not dispatch native events when currentTime is assigned.
        fireEvent.seeking(video);
        fireEvent.seeked(video);
      }
      // Do not loop seeks under sustained load at the same playhead.
      video.currentTime = 4.7;
      present(4.7);
      expect(video.currentTime).toBeCloseTo(4.7);
      video.currentTime = 4;
      expect(onSeek).not.toHaveBeenCalled();
      expect(audioPlays()).toBe(0);
      present(4);
      expect(audioPlays()).toBe(1);
      video.currentTime = 4.1;
      present(4.1);
      expect(onSeek).toHaveBeenLastCalledWith(1_100_000);
      expect(callbacks.size).toBe(1);

      // Live scrub INSIDE the same clip: its key does not change. Setting
      // decoder.currentTime jumps to 4.4 synchronously, but the compositor
      // still has the 4.1 frame. Do not restart audio on this false readiness.
      const pausesBeforeScrub = nativePause.mock.instances.filter((node) => node === audio).length;
      scrub(1_400_000);
      expect(video.currentTime).toBeCloseTo(4.4);
      expect(nativePause.mock.instances.filter((node) => node === audio).length)
        .toBeGreaterThan(pausesBeforeScrub);
      audio.currentTime = 1.4;
      fireEvent.seeked(audio);
      expect(audioPlays()).toBe(1);
      present(4.1); // Old frame must not authorize playback after the seek.
      expect(audioPlays()).toBe(1);
      present(4.4); // Real WebView2 compositor has submitted the new frame.
      expect(audioPlays()).toBe(2);

      // Backward scrub: native decoder and a delayed compositor callback
      // still agree on 4.9s, but the user requested timeline position 1.0s.
      scrub(1_000_000);
      video.currentTime = 4.9;
      const seeksBeforeStale = onSeek.mock.calls.length;
      present(4.9);
      expect(onSeek).toHaveBeenCalledTimes(seeksBeforeStale);
      expect(audioPlays()).toBe(2);
      video.currentTime = 4;
      present(4, 91);
      expect(onSeek).toHaveBeenCalledTimes(seeksBeforeStale);
      // After resynchronizing the compositor following scrub, WebView2 may
      // skip >120ms of callbacks due to UI load. Do not freeze forever.
      video.currentTime = 4.35;
      present(4.35, 99);
      expect(onSeek).toHaveBeenLastCalledWith(1_350_000);

      // Once buffering/stalling begins, a compositor callback gap is NOT
      // uninterrupted playback. A later decoder timestamp may be stale;
      // it must not move the playhead or let a WAV track run ahead.
      const beforeBuffering = onSeek.mock.calls.length;
      fireEvent.waiting(video);
      video.currentTime = 4.8;
      present(4.8, 103);
      expect(onSeek).toHaveBeenCalledTimes(beforeBuffering);
      video.currentTime = 4.35;
      present(4.35, 104); // A matching frame may re-anchor after buffering.
      fireEvent.stalled(video);
      video.currentTime = 4.85;
      present(4.85, 110);
      expect(onSeek).toHaveBeenCalledTimes(beforeBuffering);
      video.currentTime = 4.35;
      present(4.35, 111);

      // A small user scrub (20ms) does NOT exceed the normal decoder jitter
      // threshold and does not trigger native seeking. It still invalidates
      // dropped-frame recovery, otherwise a late 4.8s callback jumps ahead.
      const afterRecovery = onSeek.mock.calls.length;
      const audioPlaysBeforeShortScrub = audioPlays();
      scrub(1_370_000);
      expect(video.currentTime).toBeCloseTo(4.35);
      // Even though the old 4.35s frame and decoder are within 120ms of
      // the requested 4.37s, a fresh compositor acknowledgement is needed.
      audio.currentTime = 1.37;
      fireEvent.seeked(audio);
      expect(audioPlays()).toBe(audioPlaysBeforeShortScrub);
      video.currentTime = 4.8;
      present(4.8, 110);
      expect(onSeek).toHaveBeenCalledTimes(afterRecovery);
      expect(audioPlays()).toBe(audioPlaysBeforeShortScrub);
      video.currentTime = 4.37;
      present(4.37, 111);
      expect(onSeek).toHaveBeenCalledTimes(afterRecovery);
      expect(audioPlays()).toBe(audioPlaysBeforeShortScrub + 1);

      // Buffering invalidates even a near-playhead compositor callback:
      // it may have been queued before native playback actually resumed.
      // Audio must wait for native 'playing' and two advancing frames.
      const playsBeforeNearBuffer = audioPlays();
      fireEvent.waiting(video);
      // A second stalled event must not convert native waiting into resumed
      // playback, even if old frame callbacks continue to be delivered.
      fireEvent.stalled(video);
      video.currentTime = 4.37;
      present(4.37, 112); // A matching-but-queued frame before native playing.
      expect(audioPlays()).toBe(playsBeforeNearBuffer);
      fireEvent.playing(video);
      present(4.37, 113); // First frame after playing is only a candidate.
      expect(audioPlays()).toBe(playsBeforeNearBuffer);
      video.currentTime = 4.38;
      present(4.38, 114); // Second advancing frame confirms recovery.
      scrub(1_380_000);
      expect(audioPlays()).toBe(playsBeforeNearBuffer + 1);

      // 'stalled' means a fetch paused, not necessarily that playback did.
      // Already buffered video can continue to advance without a new 'playing'
      // event; two real advancing frame callbacks must permit WAV to resume.
      const playsBeforeStalled = audioPlays();
      fireEvent.stalled(video);
      video.currentTime = 4.38;
      present(4.38, 115);
      expect(audioPlays()).toBe(playsBeforeStalled);
      video.currentTime = 4.4;
      present(4.4, 116);
      scrub(1_400_000);
      // While video waited, the independent WAV performed its own native seek
      // to the paused timeline clock. Native currentTime changed immediately,
      // but the audio decoder must still acknowledge it with 'seeked'.
      expect(audioPlays()).toBe(playsBeforeStalled);
      fireEvent.seeked(audio);
      expect(audioPlays()).toBe(playsBeforeStalled + 1);

      // After a true buffer interruption WebView2 can resume >120 ms
      // ahead of the parked playhead. One old compositor callback must NOT
      // catch up; two strictly advancing frames after native 'playing' can.
      const beforeBufferCatchUp = onSeek.mock.calls.length;
      fireEvent.waiting(video);
      video.currentTime = 4.75;
      present(4.75, 120); // Queued before native recovery: never trust it.
      expect(onSeek).toHaveBeenCalledTimes(beforeBufferCatchUp);
      fireEvent.playing(video);
      present(4.75, 121); // First fresh frame is only a recovery candidate.
      expect(onSeek).toHaveBeenCalledTimes(beforeBufferCatchUp);
      video.currentTime = 4.79;
      present(4.79, 122); // Two forward compositor frames prove resumed Play.
      expect(onSeek).toHaveBeenLastCalledWith(1_790_000);
      expect(onSeek).toHaveBeenCalledTimes(beforeBufferCatchUp + 1);

      fireEvent.click(screen.getByRole("button", { name: "Остановить и вернуться к началу" }));
      expect(onSeek).toHaveBeenLastCalledWith(0);
      expect(callbacks.size).toBe(0);
      expect(onCommit).not.toHaveBeenCalled();
    } finally {
      // React must unmount while the native compositor mocks still exist.
      cleanupHarness?.();
      if (previousRequest) Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", previousRequest);
      else delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).requestVideoFrameCallback;
      if (previousCancel) Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", previousCancel);
      else delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).cancelVideoFrameCallback;
    }
  });

  it("relocks compositor and WAV after retiming a playing clip without changing its id", () => {
    let stopPlayback: (() => void) | null = null;
    const previousRequest = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "requestVideoFrameCallback");
    const previousCancel = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "cancelVideoFrameCallback");
    let nextFrameId = 0;
    const callbacks = new Map<number, VideoFrameRequestCallback>();
    Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
      configurable: true, value: (callback: VideoFrameRequestCallback) => {
        callbacks.set(++nextFrameId, callback);
        return nextFrameId;
      },
    });
    Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", {
      configurable: true, value: (id: number) => { callbacks.delete(id); },
    });
    try {
      const nativePlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
      const nativePause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const clip = {
        id: "retime-video", kind: "Video", media_id: mediaId,
        source_in: 0, source_out: 4_000_000, timeline_start: 0, timeline_end: 4_000_000,
        speed: 1, audio: { volume: 1, gain_db: 0, muted: false, fade_in: 0, fade_out: 0 },
      } as Sequence["tracks"][number]["clips"][number];
      const audioClip = { ...clip, id: "retime-wav", kind: "Audio" };
      const sequenceFor = (videoClip: typeof clip) => ({
        ...baseSequence, tracks: [
          { id: "v", name: "Video", kind: "Video", hidden: false, muted: false, clips: [videoClip] },
          { id: "a", name: "Audio", kind: "Audio", hidden: false, muted: false, clips: [audioClip] },
        ],
      }) as Sequence;
      const media = [{ id: mediaId }] as import("../generated/ipc").MediaRef[];
      const onSeek = vi.fn();
      const onCommit = vi.fn();
      const props = { media, selectedClip: null, selectedTrackId: null, onCommit };
      // Mirror the real parent transport: onSeek is fed back as the playhead
      // prop, never held at the previous time during compositor callbacks.
      const ClockHarness = ({ videoClip }: { videoClip: typeof clip }) => {
        const [timeUs, setTimeUs] = useState(1_000_000);
        return <PreviewPlayer {...props} sequence={sequenceFor(videoClip)}
          playheadTimeUs={timeUs} onSeek={(next) => { onSeek(next); setTimeUs(next); }} />;
      };
      const { container, rerender } = render(<ClockHarness videoClip={clip} />);
      stopPlayback = () => fireEvent.click(screen.getByRole("button", { name: "Остановить и вернуться к началу" }));
      const video = container.querySelector("video.preview-media") as HTMLVideoElement;
      const audio = screen.getByTestId("preview-audio-retime-wav") as HTMLAudioElement;
      Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      Object.defineProperty(audio, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
      fireEvent.loadedMetadata(audio);
      fireEvent.seeked(audio);
      video.currentTime = 1;
      const audioPlays = () => nativePlay.mock.instances.filter((node) => node === audio).length;
      const audioPauses = () => nativePause.mock.instances.filter((node) => node === audio).length;
      const present = (mediaTime: number, presentedFrames: number) => {
        const scheduled = [...callbacks.values()];
        callbacks.clear();
        act(() => {
          for (const callback of scheduled)
            callback(1000, { mediaTime, presentedFrames } as VideoFrameCallbackMetadata);
        });
      };
      fireEvent.click(screen.getByRole("button", { name: "Воспроизвести" }));
      fireEvent.playing(video);
      present(1, 1);
      expect(audioPlays()).toBe(1);

      // The clip keeps its React key but its source clock becomes 2x faster.
      // The previous frame still matches the SAME timeline position; it must
      // no longer authorize audio before a fresh 2x compositor submission.
      const pausesBeforeRetime = audioPauses();
      const retimed = { ...clip, speed: 2, timeline_end: 2_000_000 };
      rerender(<ClockHarness videoClip={retimed} />);
      expect(container.querySelector("video.preview-media")).toBe(video);
      expect(video.currentTime).toBeCloseTo(2);
      expect(audioPauses()).toBeGreaterThan(pausesBeforeRetime);
      expect(audioPlays()).toBe(1);

      // A 2.1s source frame maps to 1.05s of edit time, not 2.1s (the
      // mapping that a stale requestVideoFrameCallback closure would use).
      video.currentTime = 2.1;
      present(2.1, 2);
      expect(onSeek).toHaveBeenLastCalledWith(1_050_000);
      expect(audioPlays()).toBe(2);
      expect(onCommit).not.toHaveBeenCalled();
      // Stop is also performed on assertion failure, before mock APIs are restored.
    } finally {
      stopPlayback?.();
      expect(callbacks.size).toBe(0);
      if (previousRequest) Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", previousRequest);
      else delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).requestVideoFrameCallback;
      if (previousCancel) Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", previousCancel);
      else delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).cancelVideoFrameCallback;
    }
  });

  it("disables the transport when the edit contains no clips", () => {
    render(<PreviewPlayer
      sequence={baseSequence}
      selectedClip={null}
      selectedTrackId={null}
      playheadTimeUs={0}
      onSeek={vi.fn()}
      onCommit={vi.fn()}
    />);
    expect((screen.getByRole("button", { name: "Воспроизвести" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

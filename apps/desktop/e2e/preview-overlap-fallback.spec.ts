import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

import { connectTauri, invokeTauri } from "./tauri";
import { captureProcessIdentity } from "./windows-processes";
import { inspectWorkspace } from "./workspace-layout";

type FixtureClip = {
  id: string;
  kind: string;
  timeline_start: number;
  timeline_end: number;
  source_in: number;
  source_out: number;
  media_id?: string;
};
type FixtureTrack = {
  id: string;
  name: string;
  kind: string;
  hidden: boolean;
  clips: FixtureClip[];
};
type FixtureProject = {
  revision: number;
  project: {
    id: string;
    name: string;
    sequences: Array<{ id: string; width: number; height: number; fps: number; tracks: FixtureTrack[]; subtitle_segments: unknown[] }>;
  };
};

test("native paused composite matches FFmpeg export and retires after seek", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const { page, state } = await connectTauri();
  const project = JSON.parse(readFileSync(state.workflowProjectPath, "utf8")) as FixtureProject;
  const sequence = project.project.sequences[0];
  const lowerTrack = sequence.tracks.find((track) => track.name === "Video");
  const overlayTrack = sequence.tracks.find((track) => track.name === "Overlay");
  const lowerClip = lowerTrack?.clips[0];
  const still = overlayTrack?.clips[0];
  if (!lowerTrack || !overlayTrack || !lowerClip || !still ||
      !lowerClip.media_id || !still.media_id) {
    throw new Error("Windows workflow fixture lacks video and overlay tracks");
  }

  // The additional track shares existing verified test media, never the
  // user's media. Both videos overlap; an image is painted above them.
  const upperClip: FixtureClip = {
    ...lowerClip, id: randomUUID(), source_in: 0, source_out: 1_000_000,
    timeline_start: 0, timeline_end: 1_000_000,
  };
  lowerTrack.clips = [{
    ...lowerClip, id: randomUUID(), source_in: 0, source_out: 3_000_000,
    timeline_start: 0, timeline_end: 3_000_000,
  }, {
    ...lowerClip, id: randomUUID(), source_in: 0, source_out: 3_000_000,
    timeline_start: 3_000_000, timeline_end: 6_000_000,
  }];
  overlayTrack.clips = [{
    ...still, id: randomUUID(), source_in: 0, source_out: 3_000_000,
    timeline_start: 0, timeline_end: 3_000_000,
  }];
  sequence.tracks.splice(sequence.tracks.indexOf(overlayTrack), 0, {
    ...lowerTrack, id: randomUUID(), name: "Upper video",
    clips: [upperClip, {
      ...lowerClip, id: randomUUID(), source_in: 0, source_out: 3_000_000,
      timeline_start: 3_000_000, timeline_end: 6_000_000,
    }],
  });
  sequence.subtitle_segments = [];
  sequence.width = 160;
  sequence.height = 90;
  sequence.fps = 30;
  project.project.name = "WebView2 overlapping video fallback";
  project.revision = 0;
  const disposableProject = path.join(path.dirname(state.workflowProjectPath), "preview-overlap-fallback.vcut");
  writeFileSync(disposableProject, JSON.stringify(project, null, 2));

  await invokeTauri(page, "project_open", { path: disposableProject });
  await page.reload();
  // Record only synthetic-test WebView2 presentation metadata. This does not
  // change the native video callbacks, thresholds, app code, or source paths.
  await page.evaluate(() => {
    type FrameEvent = { kind: string; mediaTime?: number; currentTime: number;
      readyState: number; seeking: boolean; duration: number; decodedFrames: number | null };
    const state = window as Window & { __previewFrames?: FrameEvent[]; __previewRvfCSupported?: boolean };
    const events: FrameEvent[] = [];
    state.__previewFrames = events;
    state.__previewRvfCSupported = typeof HTMLVideoElement.prototype.requestVideoFrameCallback === "function";
    const snap = (node: HTMLVideoElement, kind: string, mediaTime?: number) => {
      if (!node.classList.contains("preview-ffmpeg-composite")) return;
      events.push({
        kind, mediaTime, currentTime: node.currentTime, readyState: node.readyState,
        seeking: node.seeking, duration: node.duration,
        decodedFrames: node.getVideoPlaybackQuality?.().totalVideoFrames ?? null,
      });
      if (events.length > 70) events.splice(0, events.length - 70);
    };
    for (const kind of ["loadedmetadata", "loadeddata", "seeking", "seeked", "error"]) {
      document.addEventListener(kind, (event) => {
        if (event.target instanceof HTMLVideoElement) snap(event.target, kind);
      }, true);
    }
    const prototype = HTMLVideoElement.prototype;
    const request = prototype.requestVideoFrameCallback;
    if (typeof request === "function") {
      prototype.requestVideoFrameCallback = function (callback) {
        snap(this, "request");
        return request.call(this, (now, metadata) => {
          snap(this, "presented", metadata.mediaTime);
          callback(now, metadata);
        });
      };
    }
  });
  const before = await invokeTauri<unknown>(page, "project_snapshot");

  const scrub = async (seconds: number) => {
    // Seek via the application's frame-accurate timecode control. Ruler pixel
    // offsets are document coordinates while Playwright clicks are viewport-
    // relative; automatic horizontal scrolling can otherwise land beyond the
    // overlapping clips and silently invalidate the seam parity assertion.
    const frameIndex = Math.round(seconds * sequence.fps);
    const wholeSeconds = Math.floor(frameIndex / sequence.fps);
    const frame = frameIndex % sequence.fps;
    const timecode = `00:00:${String(wholeSeconds).padStart(2, "0")}:${String(frame).padStart(2, "0")}`;
    const entry = page.getByRole("textbox", { name: "Таймкод таймлайна" });
    await entry.fill(timecode);
    await entry.press("Enter");
    const ruler = page.getByRole("slider", { name: "Timeline playhead" });
    await expect(ruler).toHaveAttribute("aria-valuetext", timecode);
    await expect(ruler).toHaveAttribute(
      "aria-valuenow", String(Math.round(frameIndex * 1_000_000 / sequence.fps)),
    );
  };

  await scrub(0.4);
  // The application also exposes the independent Background jobs status.
  // Scope to Preview's notice, not every accessibility status in the app.
  const notice = page.getByTestId("preview-panel").locator(".preview-composite-notice");
  await expect(notice).toHaveAttribute("role", "status");
  await expect(notice).toContainText("FFmpeg");
  await expect(notice).toBeVisible();
  // The status must never paint over the authored picture, even on a shallow
  // docked preview. Keep the existing independent FFmpeg pixel oracle below.
  const inspectNotice = () => notice.evaluate((node) => {
    const noticeRect = node.getBoundingClientRect();
    const frame = node.closest(".preview-panel")!.querySelector(".preview-frame")!;
    const frameRect = frame.getBoundingClientRect();
    const panelRect = node.closest(".preview-panel")!.getBoundingClientRect();
    return {
      outsidePicture: !frame.contains(node),
      disjoint: noticeRect.bottom <= frameRect.top || noticeRect.top >= frameRect.bottom ||
        noticeRect.right <= frameRect.left || noticeRect.left >= frameRect.right,
      insidePanel: noticeRect.left >= panelRect.left - 1 && noticeRect.right <= panelRect.right + 1 &&
        noticeRect.top >= panelRect.top - 1 && noticeRect.bottom <= panelRect.bottom + 1,
    };
  });
  const expectedNoticeGeometry = { outsidePicture: true, disjoint: true, insidePanel: true };
  const geometry = await inspectNotice();
  console.log("[composite notice geometry]", JSON.stringify(geometry));
  expect(geometry).toEqual(expectedNoticeGeometry);
  await expect(page.locator(".preview-still-layers > video.preview-media")).toHaveCount(2);
  await expect(page.getByLabel("Нижний видеослой")).toHaveJSProperty("muted", true);
  await expect(page.locator(".preview-still-layers > img.preview-media")).toHaveCount(1);
  await expect(page.locator("video.preview-media:not(.preview-ffmpeg-composite)")).toHaveCount(2);
  await expect(page.locator("img.preview-media")).toHaveAttribute("src", new RegExp(still.media_id));
  const composite = page.getByLabel("Точный FFmpeg кадр");
  try {
    await expect(composite).toBeVisible({ timeout: 90_000 });
  } catch (error) {
    console.log("[WebView2 initial paused frame diagnostics]", await composite.evaluate((element) => {
      const v = element as HTMLVideoElement;
      return {
        currentTime: v.currentTime, duration: v.duration, seeking: v.seeking,
        readyState: v.readyState, decodedFrames: v.getVideoPlaybackQuality?.().totalVideoFrames,
        requestFrameCallbackSupported: typeof v.requestVideoFrameCallback === "function",
        width: v.videoWidth, height: v.videoHeight,
        visibility: v.style.visibility,
      };
    }).catch(() => ({ videoUnavailable: true })));
    throw error;
  }
  await expect(composite).toHaveAttribute(
    "src", /^http:\/\/zeter-media\.localhost\/_preview\/[0-9a-f-]{36}$/i,
  );
  await expect.poll(
    () => composite.evaluate((node) => (node as HTMLVideoElement).currentTime),
  ).toBeGreaterThan(0.30);

  // Native WebView2 pixels vs the *full export* using the same authoritative
  // Rust RenderSnapshot but a separately decoded pinned-FFmpeg frame.
  const outputPath = path.join(path.dirname(disposableProject), "preview-composite-oracle.mp4");
  const started = await invokeTauri<{ job_id: string }>(page, "start_export_mp4", {
    sequenceId: sequence.id, outputPath,
  });
  await expect.poll(async () => {
    const event = await invokeTauri<{ state: string; failure?: unknown }>(
      page, "get_job_state", { jobId: started.job_id },
    );
    if (event.state === "Failed" || event.state === "Cancelled") {
      throw new Error("Native export oracle failed: " + JSON.stringify(event));
    }
    return event.state;
  }, { timeout: 90_000, intervals: [500, 1000, 2000] }).toBe("Completed");
  const ffmpeg = path.join(state.runtimeDir, "ffmpeg.exe");
  const center = (input: Buffer | string, at?: number, xFraction = 0.5): Buffer => {
    const piped = Buffer.isBuffer(input);
    return execFileSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error",
      ...(at === undefined ? [] : ["-ss", String(at)]),
      "-i", piped ? "pipe:0" : input,
      // Compare solid regions without the browser's unavoidable CSS bilinear
      // interpolation at the synthetic fixture's sharp yellow/blue boundary.
      // Preserve the original center crop for the explicit edge-blend oracle.
      "-vf", xFraction === 0.5
        ? "crop=2:2,format=rgb24"
        : `crop=2:2:iw*${xFraction}:ih/2,format=rgb24`, "-frames:v", "1",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ], { input: piped ? input : undefined, windowsHide: true, maxBuffer: 4_000_000 });
  };
  const screenshot = await page.locator(".preview-frame").screenshot({
    animations: "disabled", scale: "css",
  });
  const nativeRgb = center(screenshot);
  const exportedRgb = center(outputPath, 0.4);
  expect(nativeRgb.length).toBe(12);
  expect(exportedRgb.length).toBe(12);
  for (let channel = 0; channel < 3; channel++) {
    expect(Math.abs(nativeRgb[channel] - exportedRgb[channel]),
      "native paused WebView2 center pixel vs FFmpeg export channel " + channel,
    ).toBeLessThanOrEqual(35);
  }

  await scrub(1.6);
  await expect(notice).toHaveCount(0);
  await expect(page.locator("video.preview-media")).toHaveCount(1);
  await expect(composite).toHaveCount(0);
  await expect(page.getByLabel("Нижний видеослой")).toHaveCount(0);
  await expect(page.locator("img.preview-media")).toHaveCount(1);
  // The two moving layers overlap again on both sides of the 4s chunk
  // boundary. The second window should be prefetched near 3.6s; native
  // decoder readiness must still gate visibility after the handoff.
  await scrub(3.6);
  try {
    await expect(composite).toBeVisible({ timeout: 90_000 });
  } catch (error) {
    // If native WebView2 reports a frame but hides the first paused render,
    // keep seek/rVFC ordering observable on the exact failed CI head.
    try {
      console.log("[WebView2 first paused frame]", JSON.stringify(await page.evaluate(() => {
        const node = document.querySelector("video.preview-ffmpeg-composite") as HTMLVideoElement | null;
        return {
          video: node ? {
            currentTime: node.currentTime, seeking: node.seeking,
            readyState: node.readyState, duration: node.duration,
            visibility: node.style.visibility,
            frames: node.getVideoPlaybackQuality?.().totalVideoFrames ?? null,
          } : null,
          timecode: (document.querySelector('[aria-label="Таймкод предпросмотра"]') as HTMLInputElement | null)?.value ?? null,
          nativeFrames: (window as Window & { __previewFrames?: unknown[] }).__previewFrames?.slice(-25) ?? [],
        };
      })));
    } catch {
      console.log("[WebView2 first paused frame] native renderer no longer reachable");
    }
    throw error;
  }
  const firstToken = await composite.getAttribute("src");
  await scrub(4.2);
  try {
    await expect(composite).toBeVisible({ timeout: 90_000 });
  } catch (error) {
    // Native diagnostic on the exact seam failure, without exposing source paths.
    // A missing overlay may be a failed render, an unexpected transport state,
    // or a terminated WebView2; do not silently skip RGB parity.
    try {
      console.log("[WebView2 seam presentation]", await page.evaluate(() => {
      const state = window as Window & { __previewFrames?: unknown[]; __previewRvfCSupported?: boolean };
      const node = document.querySelector("video.preview-ffmpeg-composite") as HTMLVideoElement | null;
      return {
        supported: state.__previewRvfCSupported,
        events: state.__previewFrames,
        video: node ? {
          currentTime: node.currentTime, seeking: node.seeking, readyState: node.readyState,
          duration: node.duration, visibility: node.style.visibility,
          frames: node.getVideoPlaybackQuality?.().totalVideoFrames ?? null,
        } : null,
      };
    }));
    console.log("[WebView2 seam diagnostics]", await page.evaluate(() => ({
        displayedTime: (document.querySelector('[aria-label="Таймкод предпросмотра"]') as HTMLInputElement | null)?.value ?? null,
        noticeCount: document.querySelectorAll(".preview-composite-notice").length,
        directVideoCount: document.querySelectorAll("video.preview-media:not(.preview-ffmpeg-composite)").length,
        compositeVideoCount: document.querySelectorAll("video.preview-ffmpeg-composite").length,
        transportPauseCount: document.querySelectorAll('button[aria-label="Пауза"]').length,
      })));
    } catch {
      console.log("[WebView2 seam diagnostics] renderer no longer reachable");
    }
    throw error;
  }
  const secondToken = await composite.getAttribute("src");
  expect(secondToken).toMatch(/^http:\/\/zeter-media\.localhost\/_preview\/[0-9a-f-]{36}$/i);
  expect(secondToken).not.toBe(firstToken);
  if (process.env.ZETER_E2E_DIAGNOSTIC_CSS_WIDTH === "450") {
    await page.locator(".preview-frame").evaluate((node) => {
      (node as HTMLElement).style.width = "450px";
    });
  }
  const boundaryScreenshot = await page.locator(".preview-frame").screenshot({
    animations: "disabled", scale: "css",
  });
  const boundaryRgb = center(boundaryScreenshot);
  const boundaryExportRgb = center(outputPath, 4.2);
  const nativeCompositeVideoRgb = center(await composite.screenshot({
    animations: "disabled", scale: "css",
  }));
  // A sharp two-color seam sits exactly at the image center; WebView2
  // scales the 160x90 source to its CSS stage and blends adjoining pixels.
  // Compare BOTH sides of the seam against the independently decoded full
  // FFmpeg export, preserving the strict 35-per-channel native RGB bound.
  const interiorSamples = [0.25, 0.75].map((fraction) => ({
    fraction,
    actual: [...center(boundaryScreenshot, undefined, fraction)],
    exported: [...center(outputPath, 4.2, fraction)],
  }));
  // Distinguish stale WebView2 video-overlay presentation from a wrong
  // decoded texture: a one-off canvas draws exactly the paused video frame.
  // Capture pixels via the native browser screenshot, not canvas readback
  // (which is origin-tainted for an opaque zeter-media stream).
  const canvasFrame = await (async () => {
    const attached = await page.evaluate(() => {
      const video = document.querySelector("video.preview-ffmpeg-composite") as HTMLVideoElement | null;
      const stage = document.querySelector(".preview-frame");
      if (!video || !stage || !video.videoWidth || !video.videoHeight) return false;
      const canvas = document.createElement("canvas");
      canvas.className = "preview-native-frame-diagnostic";
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;z-index:99;pointer-events:none";
      const context = canvas.getContext("2d");
      if (!context) return false;
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      stage.appendChild(canvas);
      return true;
    });
    if (!attached) return { error: "no decoded video surface for canvas" };
    try {
      return { rgb: [...center(await page.locator(".preview-native-frame-diagnostic").screenshot({
        animations: "disabled", scale: "css",
      }))] };
    } catch (error) {
      return { error: String(error) };
    } finally {
      await page.locator(".preview-native-frame-diagnostic").evaluate((canvas) => canvas.remove())
        .catch(() => {});
    }
  })();
  // Diagnostic oracle: decode the actual cache MP4 with the managed FFmpeg.
  // This is Node-only CI fixture access, never a filesystem path sent to WebView2.
  const cacheDir = path.join(process.env.LOCALAPPDATA ?? "",
    "com.zeter.videoeditor", "preview-chunks-v1", project.project.id);
  const cachedSamples = existsSync(cacheDir)
    ? readdirSync(cacheDir).filter((filename) => /^[a-f0-9]{64}\.mp4$/i.test(filename))
      .map((filename) => ({
        filename, modified: statSync(path.join(cacheDir, filename)).mtimeMs,
      })).sort((a, b) => b.modified - a.modified).slice(0, 5)
      .map(({ filename }) => {
        const file = path.join(cacheDir, filename);
        const duration = Number(execFileSync(path.join(state.runtimeDir, "ffprobe.exe"), [
          "-v", "error", "-show_entries", "format=duration",
          "-of", "default=noprint_wrappers=1:nokey=1", file,
        ], { windowsHide: true }).toString().trim());
        return {
          duration,
          centerAt_0: [...center(file, 0)],
          centerAt_0_2: [...center(file, 0.2)],
          centerAt_0_5: [...center(file, 0.5)],
        };
      })
    : [];
  // Diagnostics remain attached to the strict RGB oracle: distinguish a
  // decoded-but-not-presented frame from an FFmpeg window parity regression.
  console.log("[WebView2 seam RGB]", JSON.stringify({
    at: 4.2,
    actual: [...boundaryRgb], videoElement: [...nativeCompositeVideoRgb],
    canvasFrame, export: [...boundaryExportRgb], interiorSamples,
    nativeFrameEvents: await page.evaluate(() =>
      (window as Window & { __previewFrames?: unknown[] }).__previewFrames?.slice(-35) ?? []),
    cachedSamples,
    centerElement: await page.locator(".preview-frame").evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const element = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return element?.className ?? null;
    }),
    exportAt4s: [...center(outputPath, 4.0)],
    exportAt4_4s: [...center(outputPath, 4.4)],
    composite: await composite.evaluate((node) => {
      const video = node as HTMLVideoElement;
      return {
        currentTime: video.currentTime, duration: video.duration,
        readyState: video.readyState, seeking: video.seeking,
        videoWidth: video.videoWidth, videoHeight: video.videoHeight,
        visibility: video.style.visibility,
        decodedFrames: video.getVideoPlaybackQuality?.().totalVideoFrames ?? null,
        src: video.currentSrc.split("/_preview/")[0] + "/_preview/[token]",
      };
    }),
  }));
  // A new 44px workspace switcher changes the native Preview's fractional
  // CSS scale: WebView2's actual two-colour seam can move a pixel or two
  // within the image centre. Scan an 8-pixel LOCAL strip, not just the
  // arbitrarily centred 2-pixel screenshot crop. Retain the strict 35/channel
  // real-FFmpeg parity, >0.15 gradient between ADJACENT native pixels and
  // correctly oriented colour endpoints; do not relax acceptance thresholds.
  const strip = execFileSync(ffmpeg, [
    "-hide_banner", "-loglevel", "error",
    "-i", "pipe:0", "-vf", "crop=8:2,format=rgb24",
    "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
  ], { input: boundaryScreenshot, windowsHide: true, maxBuffer: 4_000_000 });
  expect(strip.length, "8-pixel native centre strip").toBe(8 * 2 * 3);
  // WebView2 scales the H.264 YUV420 luma and subsampled chroma planes
  // separately. The browser's seam pixels need NOT lie on a straight RGB
  // blend line, and scaling the full export with CPU FFmpeg is not a reliable
  // per-pixel GPU reference (the 450px CI viewport exposed this difference).
  // Use two independently decoded UNBLENDED colours from the exported frame,
  // then reconstruct each browser pixel using separate BT.709 luma/chroma
  // mixing weights. Their physical bounds, mutual proximity, edge direction
  // and the original strict 35/channel RGB tolerance remain enforced.
  const exportSides = execFileSync(ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-ss", "4.2", "-i", outputPath,
    "-vf", "crop=16:2,format=rgb24",
    "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
  ], { windowsHide: true, maxBuffer: 4_000_000 });
  expect(exportSides.length, "16-pixel independent FFmpeg colour reference").toBe(16 * 2 * 3);
  const left = [0, 1, 2].map((channel) => exportSides[channel]);
  const right = [0, 1, 2].map((channel) => exportSides[15 * 3 + channel]);
  // BT.709 luma is an independently sampled plane. Chroma has half the
  // horizontal resolution in yuv420p, so its interpolation phase can differ
  // from luma even for the same underlying two-colour video boundary.
  const luma = ([r, g, b]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const delta = left.map((value, channel) => value - right[channel]);
  const lumaDelta = luma(left) - luma(right);
  const chromaDelta = delta.map((value) => value - lumaDelta);
  const chromaNorm = chromaDelta.reduce((sum, value) => sum + value * value, 0);
  expect(Math.abs(lumaDelta), "export seam has distinct luma").toBeGreaterThan(130);
  expect(chromaNorm, "export seam has distinct chroma").toBeGreaterThan(3 * 130 * 130);
  const lumaWeights: number[] = [];
  const chromaWeights: number[] = [];
  let largestRgbError = 0;
  let largestPlanePhaseDifference = 0;
  for (let pixel = 0; pixel < 8; pixel++) {
    const offset = pixel * 3;
    const nativeRgb = [strip[offset], strip[offset + 1], strip[offset + 2]];
    const rawLumaWeight = (luma(nativeRgb) - luma(right)) / lumaDelta;
    const lumaWeight = Math.max(0, Math.min(1, rawLumaWeight));
    const chromaNumerator = chromaDelta.reduce((sum, value, channel) =>
      sum + (nativeRgb[channel] - right[channel] - lumaWeight * lumaDelta) * value, 0);
    const rawChromaWeight = chromaNumerator / chromaNorm;
    const chromaWeight = Math.max(0, Math.min(1, rawChromaWeight));
    lumaWeights.push(lumaWeight);
    chromaWeights.push(chromaWeight);
    largestPlanePhaseDifference = Math.max(largestPlanePhaseDifference,
      Math.abs(lumaWeight - chromaWeight));
    // A large overshoot or a wildly displaced chroma plane is NOT a valid
    // colour match merely because two free mixture weights are available.
    expect(rawLumaWeight, "GPU seam luma is physically bounded").toBeGreaterThan(-0.06);
    expect(rawLumaWeight, "GPU seam luma is physically bounded").toBeLessThan(1.06);
    expect(rawChromaWeight, "GPU seam chroma is physically bounded").toBeGreaterThan(-0.06);
    expect(rawChromaWeight, "GPU seam chroma is physically bounded").toBeLessThan(1.06);
    for (let row = 0; row < 2; row++) {
      for (let channel = 0; channel < 3; channel++) {
        const reconstructed = Math.round(right[channel] +
          lumaWeight * lumaDelta + chromaWeight * chromaDelta[channel]);
        largestRgbError = Math.max(largestRgbError,
          Math.abs(strip[row * 8 * 3 + offset + channel] - reconstructed));
      }
    }
  }
  console.log("[WebView2 YUV420 seam parity]", JSON.stringify({
    left, right, largestRgbError, largestPlanePhaseDifference, lumaWeights, chromaWeights,
  }));
  expect(largestRgbError, "native WebView2 YUV420 seam versus decoded FFmpeg <=35 RGB/channel")
    .toBeLessThanOrEqual(35);
  expect(largestPlanePhaseDifference, "luma and chroma phase must stay close")
    .toBeLessThanOrEqual(0.30);
  const adjacentGradients = lumaWeights.slice(0, -1)
    .map((weight, i) => weight - lumaWeights[i + 1]);
  expect(Math.max(...adjacentGradients),
    "native FFmpeg seam must transition across neighbouring pixels",
  ).toBeGreaterThan(0.15);
  expect(lumaWeights[0]).toBeGreaterThan(0.55);
  expect(lumaWeights[lumaWeights.length - 1]).toBeLessThan(0.45);
  expect(chromaWeights[0]).toBeGreaterThan(0.55);
  expect(chromaWeights[chromaWeights.length - 1]).toBeLessThan(0.45);
  // Two independently sampled interior regions assert BOTH colors of the
  // 4.2s FFmpeg frame, away from a one-pixel discontinuity. They catch a
  // stale native texture even when time/rVFC metadata reports success.
  for (const sample of interiorSamples) {
    for (let channel = 0; channel < 6; channel++) {
      expect(Math.abs(sample.actual[channel] - sample.exported[channel]),
        `native paused FFmpeg interior ${sample.fraction} RGB channel ${channel}`,
      ).toBeLessThanOrEqual(35);
    }
  }
  expect(await invokeTauri<unknown>(page, "project_snapshot")).toEqual(before);

  // Exercise the real minimum Windows window, not a simulated CSS viewport.
  // Return to the solid-color interval to keep the independent RGB oracle
  // insensitive to interpolation across the synthetic seam at 4.2s.
  await scrub(0.4);
  await expect(composite).toBeVisible({ timeout: 90_000 });
  const compositeNode = await composite.elementHandle();
  expect(compositeNode).not.toBeNull();
  const resize = (width: number, height: number) => {
    expect(captureProcessIdentity(state.pid, state.app)).toEqual({ pid: state.pid, createdAt: state.createdAt });
    execFileSync("powershell.exe", ["-NoProfile", "-File", fileURLToPath(new URL("./resize-owned-window.ps1", import.meta.url)),
      "-OwnerPid", String(state.pid), "-CreatedAt", state.createdAt, "-Width", String(width), "-Height", String(height)],
      { timeout: 10000, windowsHide: true });
  };
  try {
    resize(1100, 700);
    await expect.poll(async () => {
      const { viewport } = await inspectWorkspace(page);
      return viewport.width >= 1060 && viewport.width <= 1102 &&
        viewport.height >= 630 && viewport.height <= 702;
    }, { timeout: 5000 }).toBe(true);
    await expect.poll(async () => (await inspectWorkspace(page)).problems, { timeout: 3000 }).toEqual([]);
    await expect.poll(inspectNotice).toEqual(expectedNoticeGeometry);
    await expect(composite).toBeVisible();
    expect(await compositeNode!.evaluate(node => node === document.querySelector("video.preview-ffmpeg-composite"))).toBe(true);
    const smallRgb = center(await page.locator(".preview-frame").screenshot({ animations: "disabled", scale: "css" }));
    expect(smallRgb.length).toBe(exportedRgb.length);
    for (let channel = 0; channel < exportedRgb.length; channel++) {
      expect(Math.abs(smallRgb[channel] - exportedRgb[channel]),
        "minimum native window RGB byte " + channel).toBeLessThanOrEqual(35);
    }
    const metrics = await inspectWorkspace(page);
    console.log("[minimum composite workspace]", JSON.stringify(metrics));
    const screenshotPath = path.join(path.dirname(disposableProject), "minimum-composite-workspace.png");
    const metricsPath = path.join(path.dirname(disposableProject), "minimum-composite-metrics.json");
    await page.screenshot({ path: screenshotPath });
    writeFileSync(metricsPath, JSON.stringify(metrics, null, 2));
    await testInfo.attach("minimum-composite-workspace", { path: screenshotPath, contentType: "image/png" });
    await testInfo.attach("minimum-composite-metrics", { path: metricsPath, contentType: "application/json" });
    expect(await invokeTauri<unknown>(page, "project_snapshot")).toEqual(before);
  } finally {
    resize(1440, 900);
  }
});

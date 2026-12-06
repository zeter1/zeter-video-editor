import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { connectTauri, invokeTauri } from "./tauri";

type FixtureClip = {
  id: string;
  media_id: string;
  source_in: number;
  source_out: number;
  timeline_start: number;
  timeline_end: number;
  speed: number;
};

type FixtureProject = {
  revision: number;
  project: {
    name: string;
    media: Array<{ id: string; absolute_path: string; project_relative_path: string | null;
      file_size: number; duration: number | null; width: number | null; height: number | null }>;
    sequences: Array<{
      id: string; name: string; fps: number;
      subtitle_segments: unknown[];
      tracks: Array<{ id: string; name: string; clips: FixtureClip[] }>;
    }>;
  };
};

test("real WebView2 holds WAV at a zero-gap A→B cut until trimmed video seeks to 4s", async () => {
  const { page, state } = await connectTauri();
  // Copy the verified Rust fixture, never mutate the original or source media.
  const project = JSON.parse(readFileSync(state.workflowProjectPath, "utf8")) as FixtureProject;
  const track = (name: string) => {
    const found = project.project.sequences[0].tracks.find((item) => item.name === name);
    if (!found) throw new Error(`Missing verified test track: ${name}`);
    return found;
  };
  const firstSource = track("Video").clips[0];
  const wavSource = track("Audio").clips[0];
  const secondId = randomUUID();
  project.project.name = "Stage C adjacent A/V cut";
  project.revision = 0;
  track("Video").clips = [
    {
      ...firstSource,
      source_in: 0, source_out: 1_500_000,
      timeline_start: 0, timeline_end: 1_500_000, speed: 1,
    },
    {
      ...firstSource, id: secondId,
      source_in: 4_000_000, source_out: 5_500_000,
      timeline_start: 1_500_000, timeline_end: 3_000_000, speed: 1,
    },
  ];
  track("Overlay").clips = [];
  track("Text").clips = [];
  track("Audio").clips = [{
    ...wavSource,
    source_in: 0, source_out: 3_000_000,
    timeline_start: 0, timeline_end: 3_000_000, speed: 1,
  }];
  const disposablePath = path.join(
    path.dirname(state.workflowProjectPath),
    "stage-c-adjacent-av-cut.vcut",
  );
  writeFileSync(disposablePath, JSON.stringify(project, null, 2));
  await invokeTauri(page, "project_open", { path: disposablePath });
  await page.reload();

  const before = await invokeTauri<unknown>(page, "project_snapshot");
  const video = page.locator("video.preview-media");
  const audio = page.locator(`[data-testid="preview-audio-${wavSource.id}"]`);
  await expect(video).toHaveCount(1);
  await expect(audio).toHaveCount(1);
  await expect.poll(
    () => video.evaluate((node) => (node as HTMLVideoElement).readyState),
    { timeout: 15_000 },
  ).toBeGreaterThan(0);

  await page.getByRole("button", { name: "Воспроизвести", exact: true }).click();
  await expect(page.getByRole("button", { name: "Пауза", exact: true })).toBeVisible();

  // Two consecutive clips share a media ID but have distinct source in-points:
  // their <video> elements MUST be replaced and the new one must seek to 4s.
  // Check the actual WebView2 decoders, not a fake DOM or clock.
  await expect.poll(async () => {
    return video.evaluate((node) => (node as HTMLVideoElement).currentTime);
  }, { intervals: [50, 100, 150], timeout: 15_000 }).toBeGreaterThan(4.1);

  // Measure the drift between both native clocks, accounting for B's
  // 4s source in-point and its 1.5s timeline offset. At least one aligned,
  // playable sample is required while both decoders run.
  await expect.poll(async () => page.evaluate((audioId) => {
    const videoNode = document.querySelector("video.preview-media") as HTMLVideoElement | null;
    const audioNode = document.querySelector(
      `[data-testid="preview-audio-${audioId}"]`,
    ) as HTMLAudioElement | null;
    if (!videoNode || !audioNode ||
        videoNode.currentTime < 4.1 || videoNode.paused || videoNode.seeking ||
        audioNode.paused || audioNode.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      return Number.POSITIVE_INFINITY;
    }
    const videoTimelineSeconds = 1.5 + (videoNode.currentTime - 4);
    return Math.abs(videoTimelineSeconds - audioNode.currentTime);
  }, wavSource.id), {
    intervals: [50, 100, 150], timeout: 15_000,
  }).toBeLessThan(0.3);

  await page.getByRole("button", { name: "Пауза", exact: true }).click();
  await expect.poll(() => video.evaluate(
    (node) => (node as HTMLVideoElement).paused,
  )).toBe(true);
  await expect.poll(() => audio.evaluate(
    (node) => (node as HTMLAudioElement).paused,
  )).toBe(true);

  // Pause/restart/Stop are transport operations, never Rust timeline edits.
  await page.getByRole("button", { name: "Воспроизвести", exact: true }).click();
  await expect(page.getByRole("button", { name: "Пауза", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Остановить и вернуться к началу", exact: true }).click();
  await expect(page.getByRole("slider", { name: "Timeline playhead" })).toHaveAttribute("aria-valuenow", "0");
  expect(await invokeTauri<unknown>(page, "project_snapshot")).toEqual(before);
});

test("native Preview and Timeline timecodes share exact frame navigation without edits", async ({}, testInfo) => {
  const { page, state } = await connectTauri();
  const project = JSON.parse(readFileSync(state.workflowProjectPath, "utf8")) as FixtureProject;
  const sequence = project.project.sequences[0];
  const track = (name: string) => {
    const found = sequence.tracks.find((item) => item.name === name);
    if (!found) throw new Error("Missing fixture track: " + name);
    return found;
  };
  const videoClip = track("Video").clips[0];
  const audioClip = track("Audio").clips[0];
  // A one-frame error changes the whole image, not just a timestamp. This
  // disposable 30fps source is independently decoded by the pinned FFmpeg.
  // Neutral luminance levels avoid a BT.601/709 chroma-matrix mismatch between
  // native WebView2 and FFmpeg; neighboring frames differ by >150 RGB levels.
  const ffmpeg = path.join(state.runtimeDir, "ffmpeg.exe");
  const codedVideo = path.join(path.dirname(state.workflowProjectPath), "zve-038-frame-coded.mp4");
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
    "color=c=0x303030:size=320x180:rate=30:duration=4,drawbox=x=0:y=0:w=iw:h=ih:color=0xe0e0e0:t=fill:enable='mod(n,2)'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0", codedVideo], { windowsHide: true });
  const codedMediaId = randomUUID();
  project.project.media.push({ id: codedMediaId, absolute_path: codedVideo, project_relative_path: path.basename(codedVideo),
    file_size: statSync(codedVideo).size, duration: 4_000_000, width: 320, height: 180 });
  project.project.name = "ZVE-038 timecode acceptance";
  sequence.subtitle_segments = [];
  project.revision = 0;
  track("Overlay").clips = [];
  track("Text").clips = [];
  track("Video").clips = [{ ...videoClip, media_id: codedMediaId, source_in: 0, source_out: 4_000_000,
    timeline_start: 0, timeline_end: 4_000_000, speed: 1 }];
  track("Audio").clips = [{ ...audioClip, source_in: 0, source_out: 4_000_000,
    timeline_start: 0, timeline_end: 4_000_000, speed: 1 }];
  const fractional = { ...structuredClone(sequence), id: randomUUID(), name: "Fractional FPS",
    fps: 30_000 / 1001, tracks: sequence.tracks.map(t => ({ ...t, id: randomUUID(), clips: [] })) };
  project.project.sequences.push(fractional);
  const disposablePath = path.join(path.dirname(state.workflowProjectPath), "zve-038-timecode.vcut");
  writeFileSync(disposablePath, JSON.stringify(project, null, 2));
  await invokeTauri(page, "project_open", { path: disposablePath });
  await page.reload();
  const before = await invokeTauri<unknown>(page, "project_snapshot");
  const preview = page.getByRole("textbox", { name: "Таймкод предпросмотра", exact: true });
  const timeline = page.getByRole("textbox", { name: "Таймкод таймлайна", exact: true });
  const ruler = page.getByRole("slider", { name: "Timeline playhead" });
  const video = page.locator("video.preview-media");
  const audio = page.getByTestId("preview-audio-" + audioClip.id);
  const checkFrame = async (label: string, us: number) => {
    await expect(preview).toHaveValue(label);
    await expect(timeline).toHaveValue(label);
    await expect(ruler).toHaveAttribute("aria-valuenow", String(us));
    await expect.poll(() => video.evaluate((node, target) => {
      const media = node as HTMLVideoElement;
      return media.paused && !media.seeking && media.readyState >= 2
        ? Math.abs(media.currentTime - target) : Infinity;
    }, us / 1e6)).toBeLessThan(0.002);
    await expect.poll(() => audio.evaluate((node, target) => {
      const media = node as HTMLAudioElement;
      return media.paused && !media.seeking && media.readyState >= 2
        ? Math.abs(media.currentTime - target) : Infinity;
    }, us / 1e6)).toBeLessThan(0.002);
  };
  const undo = page.getByRole("button", { name: "Отменить", exact: true });
  const redo = page.getByRole("button", { name: "Повторить", exact: true });
  const undoBefore = await undo.isEnabled();
  const redoBefore = await redo.isEnabled();
  const rgb = (input: Buffer | string, frame?: number) => execFileSync(ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-i", typeof input === "string" ? input : "pipe:0",
      "-vf", (frame === undefined ? "" : "select=eq(n\\," + frame + "),") + "crop=2:2,format=rgb24",
      "-frames:v", "1", "-f", "rawvideo", "pipe:1"],
    { input: Buffer.isBuffer(input) ? input : undefined, windowsHide: true });
  const verifyPixels = async (frame: number) => {
    const expected = rgb(codedVideo, frame);
    expect(expected).toHaveLength(12);
    const wrong = rgb(codedVideo, frame + 1);
    expect(wrong).toHaveLength(12);
    expect(Math.abs(expected[0] - wrong[0])).toBeGreaterThan(150);
    await expect.poll(async () => {
      const shown = rgb(await page.locator(".preview-frame").screenshot({ animations: "disabled", scale: "css" }));
      expect(shown).toHaveLength(12);
      return Math.max(...Array.from(shown, (channel, i) => Math.abs(channel - expected[i])));
    }, { timeout: 10_000 }).toBeLessThanOrEqual(35);
  };
  await preview.fill("00:00:02:15");
  await preview.press("Enter");
  await checkFrame("00:00:02:15", 2_500_000);
  await verifyPixels(75);
  await page.getByRole("button", { name: "Предыдущий кадр", exact: true }).click();
  await checkFrame("00:00:02:14", 2_466_667);
  await verifyPixels(74);
  await page.getByRole("button", { name: "Следующий кадр", exact: true }).click();
  await checkFrame("00:00:02:15", 2_500_000);
  await timeline.fill("00:00:00:15");
  await timeline.press("Enter");
  await checkFrame("00:00:00:15", 500_000);
  await preview.fill("12:00:00:00");
  await preview.press("Enter");
  await expect(preview).toHaveAttribute("aria-invalid", "true");
  await expect(ruler).toHaveAttribute("aria-valuenow", "500000");
  await preview.press("Escape");
  await checkFrame("00:00:00:15", 500_000);
  await timeline.fill("00:00:03:00");
  await preview.focus();
  await checkFrame("00:00:00:15", 500_000);
  await page.getByRole("button", { name: "Воспроизвести", exact: true }).click();
  await expect.poll(() => video.evaluate(node => (node as HTMLVideoElement).currentTime)).toBeGreaterThan(0.65);
  await timeline.fill("00:00:01:15");
  await expect(timeline).toHaveValue("00:00:01:15");
  await timeline.press("Enter");
  await expect(page.getByRole("button", { name: "Воспроизвести", exact: true })).toBeVisible();
  await checkFrame("00:00:01:15", 1_500_000);
  // Real WebView2 layout: no control may overlap its neighbor or escape its
  // pane, including the zoom label that previously shrank under timecode.
  const assertControlsFit = async () => {
    for (const selector of [".preview-controls", ".timeline-inline-toolbar"]) {
      const overlaps = await page.locator(selector).evaluate(node => {
        const parent = node.getBoundingClientRect();
        const children = [...node.children].map(c => ({ rect: c.getBoundingClientRect(), name: c.textContent }));
        const failures: string[] = [];
        for (const [i, child] of children.entries()) {
          const a = child.rect;
          if (a.left < parent.left - 1 || a.right > parent.right + 1 ||
              a.top < parent.top - 1 || a.bottom > parent.bottom + 1) failures.push("clipped: " + child.name);
          for (const b of children.slice(i + 1)) {
            if (Math.min(a.right, b.rect.right) - Math.max(a.left, b.rect.left) > 1 &&
                Math.min(a.bottom, b.rect.bottom) - Math.max(a.top, b.rect.top) > 1)
              failures.push("overlap: " + child.name + " / " + b.name);
          }
        }
        return failures;
      });
      expect(overlaps, selector).toEqual([]);
    }
  };
  await assertControlsFit();
  await page.screenshot({ path: testInfo.outputPath("zve-038-native-timecode.png") });
  // Recreate the central pane width at the supported minimum window size
  // without changing the OS display or emulating a browser viewport.
  const workspace = page.locator(".workspace-grid");
  const originalColumns = await workspace.evaluate(node => (node as HTMLElement).style.gridTemplateColumns);
  try {
    await workspace.evaluate(node => { (node as HTMLElement).style.gridTemplateColumns = "220px 640px 240px"; });
    await assertControlsFit();
    await page.screenshot({ path: testInfo.outputPath("zve-038-narrow-pane.png") });
  } finally {
    await workspace.evaluate((node, value) => { (node as HTMLElement).style.gridTemplateColumns = value; }, originalColumns);
  }
  await preview.fill("00:00:03:29");
  await preview.press("Enter");
  await checkFrame("00:00:03:29", 3_966_667);
  await page.getByRole("button", { name: "Остановить и вернуться к началу", exact: true }).click();
  await checkFrame("00:00:00:00", 0);
  const sequences = page.getByRole("combobox", { name: "Последовательность", exact: true });
  await sequences.selectOption(fractional.id);
  await expect(preview).toHaveValue("00:00:00:00");
  await timeline.fill("00:00:05:15");
  await timeline.press("Enter");
  await expect(preview).toHaveValue("00:00:05:15");
  await expect(ruler).toHaveAttribute("aria-valuenow", "5505500");
  await sequences.selectOption(sequence.id);
  await checkFrame("00:00:00:00", 0);
  expect(await undo.isEnabled()).toBe(undoBefore);
  expect(await redo.isEnabled()).toBe(redoBefore);
  expect(await invokeTauri<unknown>(page, "project_snapshot")).toEqual(before);
});

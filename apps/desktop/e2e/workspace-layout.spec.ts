import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectTauri, invokeTauri } from "./tauri";
import { captureProcessIdentity } from "./windows-processes";
import { inspectWorkspace } from "./workspace-layout";

test("native workspace fits client and preserves editor state across window resize", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const { page, state } = await connectTauri();
  await invokeTauri(page, "project_open", { path: state.workflowProjectPath });
  await page.reload();
  const preview = page.getByRole("textbox", { name: "Таймкод предпросмотра", exact: true });
  const timeline = page.getByRole("textbox", { name: "Таймкод таймлайна", exact: true });
  await preview.fill("00:00:01:00");
  await preview.press("Enter");
  await expect(timeline).toHaveValue("00:00:01:00");
  const before = await invokeTauri(page, "project_snapshot");
  const video = await page.locator("video.preview-media").first().elementHandle();
  expect(video).not.toBeNull();
  const timelineElement = await page.locator(".timeline-panel").elementHandle();
  const resize = (width: number, height: number) => {
    expect(captureProcessIdentity(state.pid, state.app)).toEqual({ pid: state.pid, createdAt: state.createdAt });
    execFileSync("powershell.exe", ["-NoProfile", "-File", fileURLToPath(new URL("./resize-owned-window.ps1", import.meta.url)),
      "-OwnerPid", String(state.pid), "-CreatedAt", state.createdAt, "-Width", String(width), "-Height", String(height)],
      { timeout: 10000, windowsHide: true });
  };
  try {
    for (const [width, height] of [[1920,1080],[1440,900],[1337,800],[1336,800],[1280,800],[1197,750],[1196,750],[1120,750],[1100,700],[1440,900],[1100,700]]) {
      resize(width, height);
      // The requested logical outer size is not the WebView2 client size.
      await expect.poll(async () => {
        const { viewport } = await inspectWorkspace(page);
        return viewport.width >= width - 40 && viewport.width <= width + 2 &&
          viewport.height >= height - 70 && viewport.height <= height + 2;
      }, { timeout: 5000, message: "actual native viewport for " + width + "x" + height }).toBe(true);
      // Wait until the native resize and layout settle, not a simulated viewport.
      await expect.poll(async () => (await inspectWorkspace(page)).problems, {
        message: "workspace at outer " + width + "x" + height,
        timeout: 3000,
      }).toEqual([]);
      const metrics = await inspectWorkspace(page);
      await testInfo.attach("layout-" + width + "x" + height, { body: JSON.stringify(metrics), contentType: "application/json" });
      await expect(preview).toHaveValue("00:00:01:00");
      await expect(timeline).toHaveValue("00:00:01:00");
      expect(await video!.evaluate(n => n === document.querySelector("video.preview-media"))).toBe(true);
      expect(await timelineElement!.evaluate(n => n === document.querySelector(".timeline-panel"))).toBe(true);
      // Real user action at each size; verify synchronized timecode without a project edit.
      await timeline.fill("00:00:01:01");
      await timeline.press("Enter");
      await expect(preview).toHaveValue("00:00:01:01");
      await preview.fill("00:00:01:00");
      await preview.press("Enter");
      await expect(timeline).toHaveValue("00:00:01:00");
    }
    expect(await invokeTauri(page, "project_snapshot")).toEqual(before);
  } finally {
    resize(1440, 900);
  }
});

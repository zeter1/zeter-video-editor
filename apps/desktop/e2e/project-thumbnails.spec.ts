import { expect, test } from "@playwright/test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectTauri, invokeTauri, restartTauri } from "./tauri";

test("native home shows a real source frame and falls back when media disappears", async () => {
  test.setTimeout(60_000);
  const initial = await connectTauri();
  await expect(initial.page.getByTestId("app-shell")).toBeVisible();
  const ready = await initial.page.getByRole("heading", { name: "Ваши проекты" }).isVisible()
    ? initial : await restartTauri(initial.state);
  const { page, state } = ready;
  const root = path.join(path.dirname(state.projectPath), "thumbnail-library");
  mkdirSync(root);
  const projectPath = path.join(root, "Thumbnail.vcut");
  const sourceDoc = JSON.parse(readFileSync(state.workflowProjectPath, "utf8"));
  const video = sourceDoc.project.media.find((item: {width: number | null; duration: number | null}) => item.width && item.duration);
  const original = readFileSync(video.absolute_path);
  const localMedia = path.join(root, "thumbnail-source.mp4");
  writeFileSync(localMedia, original, { flag: "wx" });
  video.absolute_path = localMedia;
  video.project_relative_path = path.basename(localMedia);
  sourceDoc.project.name = "Thumbnail project";
  const projectBytes = Buffer.from(JSON.stringify(sourceDoc));
  writeFileSync(projectPath, projectBytes, { flag: "wx" });
  await invokeTauri(page, "project_library_write_state", { key: "location", json: JSON.stringify({ root, folders: [] }) });
  await invokeTauri(page, "project_library_write_state", { key: "recent", json: JSON.stringify([
    { path: projectPath, name: "Thumbnail project", openedAt: Date.now(), durationUs: 4_000_000 },
  ]) });
  await page.reload();
  const libraryCard = page.getByRole("button", { name: "Открыть файл Thumbnail.vcut" });
  await libraryCard.scrollIntoViewIfNeeded();
  const libraryImage = libraryCard.getByTestId("project-source-thumbnail");
  // Refresh deliberately unmounts the old list while the native directory read
  // runs. Wait for that exact card to detach, then resolve the replacement.
  const refreshLibrary = async () => {
    const previous = await libraryCard.elementHandle();
    try {
      await page.getByRole("button", { name: "Обновить папку", exact: true }).click();
      await page.waitForFunction(node => !node.isConnected, previous);
      await expect(libraryCard).toBeVisible();
      await libraryCard.scrollIntoViewIfNeeded();
    } finally { await previous.dispose(); }
  };
  await expect(libraryImage).toBeVisible({timeout: 15_000});
  await expect.poll(() => libraryImage.evaluate((node: HTMLImageElement) => [node.naturalWidth, node.naturalHeight])).toEqual([640, 360]);
  const firstSrc = await libraryImage.getAttribute("src");
  expect(firstSrc).toMatch(/^data:image\/jpeg;base64,/);
  const recentCard = page.getByRole("button", { name: "Открыть Thumbnail project", exact: true });
  await recentCard.scrollIntoViewIfNeeded();
  const recentImage = recentCard.getByTestId("project-source-thumbnail");
  await expect(recentImage).toBeVisible({timeout: 15_000});
  await expect(recentImage).toHaveAttribute("src", firstSrc!);
  expect(readFileSync(projectPath)).toEqual(projectBytes);
  expect(readFileSync(localMedia)).toEqual(original);

  // The cache must not mask a missing original after a refresh.
  const held = localMedia + ".held";
  renameSync(localMedia, held);
  try {
    await refreshLibrary();
    await expect(libraryCard.getByText("VCUT", { exact: true })).toBeVisible();
    await expect(libraryImage).toHaveCount(0);
    await page.getByRole("button", { name: "Обновить", exact: true }).click();
    await recentCard.scrollIntoViewIfNeeded();
    await expect(recentCard.getByText("VCUT", { exact: true })).toBeVisible();
    await expect(recentImage).toHaveCount(0);
    expect(await invokeTauri(page, "project_library_thumbnail", { path: projectPath })).toBeNull();
  } finally { renameSync(held, localMedia); }
  await refreshLibrary();
  await expect(libraryImage).toBeVisible({timeout: 15_000});
  await expect(libraryImage).toHaveAttribute("src", firstSrc!);
  expect(readFileSync(projectPath)).toEqual(projectBytes);
  expect(readFileSync(localMedia)).toEqual(original);
});

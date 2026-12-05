import { expect, test } from "@playwright/test";
import { mkdirSync, readFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { connectTauri, invokeTauri, restartTauri } from "./tauri";

const runPicker = promisify(execFile);
const pickerScript = fileURLToPath(new URL("./native-file-picker.ps1", import.meta.url));
async function chooseMissingProject(ownerPid: number, selectedPath?: string): Promise<void> {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", pickerScript,
    "-OwnerPid", String(ownerPid), "-Title", "Найти перемещённый проект"];
  if (selectedPath === undefined) args.push("-Cancel");
  else args.push("-SelectedPath", selectedPath);
  try {
    await runPicker("powershell.exe", args, { timeout: 20_000, windowsHide: true });
  } catch (error) {
    const detail = error as Error & { stdout?: string; stderr?: string; killed?: boolean; signal?: string };
    throw new Error(`${detail.message}; killed=${detail.killed}; signal=${detail.signal}; stdout=${detail.stdout}; stderr=${detail.stderr}`);
  }
}

test("native home creates and reopens projects in real nested folders without overwriting", async () => {
  test.setTimeout(120000);
  const initial = await connectTauri();
  await expect(initial.page.getByTestId("app-shell")).toBeVisible();
  // This spec may follow other native tests in a shared CI shard.
  const ready = await initial.page.getByRole("heading", { name: "Ваши проекты" }).isVisible() ? initial : await restartTauri(initial.state);
  const { page, state } = ready;
  const root = path.join(path.dirname(state.projectPath), "home-library");
  mkdirSync(root);
  const media = path.join(root, "original.mp4");
  writeFileSync(media, "immutable fixture");
  await expect(page.getByRole("heading", { name: "Ваши проекты" })).toBeVisible();
  // Seed the chosen root in the isolated E2E profile; the native folder picker
  // is outside CDP. All directory and project operations below are real.
  await invokeTauri(page, "project_library_write_state", {key: "location", json: JSON.stringify({root, folders: []})});
  await invokeTauri(page, "project_library_write_state", {key: "recent", json: "[]"});
  await page.reload();
  await page.getByLabel("Название новой папки").fill("Интервью");
  await page.getByRole("button", { name: "Новая папка", exact: true }).click();
  await page.getByRole("button", { name: "Открыть папку Интервью" }).click();
  await page.getByLabel("Название новой папки").fill("Shorts");
  await page.getByRole("button", { name: "Новая папка", exact: true }).click();
  await page.getByRole("button", { name: "Открыть папку Shorts" }).click();
  await page.getByLabel("Название проекта в папке").fill("Первый");
  await page.getByRole("button", { name: "Создать .vcut в папке", exact: true }).click();
  await expect(page.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  const first = path.join(root, "Интервью", "Shorts", "Первый.vcut");
  expect(existsSync(first)).toBe(true);
  const before = readFileSync(first);
  await page.getByRole("button", { name: "Главная", exact: true }).click();
  await expect(page.getByRole("button", { name: "Открыть Первый", exact: true })).toBeVisible();
  await page.getByLabel("Название проекта в папке").fill("Первый");
  await page.getByRole("button", { name: "Создать .vcut в папке", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(readFileSync(first)).toEqual(before);
  await page.getByRole("button", { name: "Продолжить текущий проект" }).click();
  await expect(page.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Главная", exact: true }).click();
  await page.getByRole("button", { name: "На уровень выше" }).click();
  await page.getByLabel("Название проекта в папке").fill("Второй");
  await page.getByRole("button", { name: "Создать .vcut в папке", exact: true }).click();
  await expect(page.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  const second = path.join(root, "Интервью", "Второй.vcut");
  expect(existsSync(second)).toBe(true);
  await page.getByRole("button", { name: "Главная", exact: true }).click();
  // Register an actual external project through native IPC (the OS picker is outside CDP).
  const external = path.join(path.dirname(state.projectPath), "External.vcut");
  const externalDoc = JSON.parse(before.toString("utf8"));
  externalDoc.project.name = "Внешний";
  const externalBytes = Buffer.from(JSON.stringify(externalDoc));
  writeFileSync(external, externalBytes, { flag: "wx" });
  const externalReference = { root, folders: ["Интервью"], targetPath: external };
  await invokeTauri(page, "project_library_add_reference", externalReference);
  await expect(invokeTauri(page, "project_library_add_reference", externalReference)).rejects.toBeDefined();
  const linkFile = path.join(root, "Интервью", "External.vcut.zeter-link");
  expect(existsSync(linkFile)).toBe(true);
  const restarted = await restartTauri(state);
  const next = restarted.page;
  await expect(next.getByRole("heading", { name: "Ваши проекты" })).toBeVisible();
  await expect(next.getByRole("button", { name: "Открыть файл Второй.vcut" })).toBeVisible();
  const link = next.getByRole("button", { name: "Открыть ссылку External.vcut" });
  await expect(link).toBeEnabled();
  renameSync(external, external + ".held");
  await next.getByRole("button", { name: "Обновить папку" }).click();
  await expect(link).toBeDisabled();
  renameSync(external + ".held", external);
  await next.getByRole("button", { name: "Обновить папку" }).click();
  await expect(link).toBeEnabled();
  await link.click();
  await expect(next.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  expect((await invokeTauri<{project: {name: string}}>(next, "project_snapshot")).project.name).toBe("Внешний");
  await next.getByRole("button", { name: "Главная", exact: true }).click();
  await next.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await next.getByRole("button", { name: "Убрать ссылку External.vcut" }).click();
  await expect(link).toHaveCount(0);
  expect(existsSync(linkFile)).toBe(false);
  expect(readFileSync(external)).toEqual(externalBytes);
  await next.getByLabel("Поиск проектов").fill("Первый");
  await expect(next.getByRole("button", { name: "Открыть Второй", exact: true })).toHaveCount(0);
  await next.getByRole("button", { name: "Открыть Первый", exact: true }).click();
  await expect(next.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  const snapshot = await invokeTauri<{project: {name: string}}>(next, "project_snapshot");
  expect(snapshot.project.name).toBe("Первый");
  await next.getByRole("button", { name: "Главная", exact: true }).click();
  const secondBytes = readFileSync(second);
  const movedSecond = path.join(path.dirname(second), "Второй перенесён.vcut");
  renameSync(second, movedSecond);
  await next.getByRole("button", { name: "Обновить", exact: true }).click();
  await expect(next.getByText("Файл не найден", { exact: true })).toBeVisible();
  const findMissing = next.getByRole("button", { name: "Найти файл: Второй" });
  const readHistory = async () => JSON.parse(await invokeTauri<string>(next, "project_library_read_state", { key: "recent" })) as { path: string }[];
  const historyBefore = await readHistory();
  await Promise.all([chooseMissingProject(restarted.state.pid), findMissing.click()]);
  await expect(findMissing).toBeEnabled();
  expect(await readHistory()).toEqual(historyBefore);
  expect((await invokeTauri<{project: {name: string}}>(next, "project_snapshot")).project.name).toBe("Первый");
  const invalid = path.join(path.dirname(second), "invalid.vcut");
  writeFileSync(invalid, "not a project", {flag: "wx"});
  await Promise.all([chooseMissingProject(restarted.state.pid, invalid), findMissing.click()]);
  await expect(next.getByRole("alert")).toBeVisible();
  await expect(findMissing).toBeEnabled();
  expect(await readHistory()).toEqual(historyBefore);
  expect((await invokeTauri<{project: {name: string}}>(next, "project_snapshot")).project.name).toBe("Первый");
  await Promise.all([chooseMissingProject(restarted.state.pid, movedSecond), findMissing.click()]);
  await expect(next.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  expect((await invokeTauri<{project: {name: string}}>(next, "project_snapshot")).project.name).toBe("Второй");
  const afterHistory = await readHistory();
  expect(afterHistory.some(item => item.path === second)).toBe(false);
  expect(afterHistory.filter(item => item.path === movedSecond)).toHaveLength(1);
  expect(afterHistory.some(item => item.path === first)).toBe(true);
  expect(readFileSync(movedSecond)).toEqual(secondBytes);
  await next.getByRole("button", { name: "Главная", exact: true }).click();
  await expect(next.getByRole("button", { name: "Открыть Второй", exact: true })).toBeEnabled();
  await next.getByRole("button", { name: "Убрать из недавних: Второй" }).click();
  expect(readFileSync(movedSecond)).toEqual(secondBytes);
  expect(readFileSync(first)).toEqual(before);
  expect(readFileSync(media, "utf8")).toBe("immutable fixture");

  // Close the active project, then rename a project-only nested folder.
  await next.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await expect(next.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);
  await next.getByRole("button", { name: "Переименовать Shorts", exact: true }).click();
  await next.getByLabel("Новое имя").fill("Вертикальные");
  await next.getByRole("button", { name: "Сохранить имя", exact: true }).click();
  await expect(next.getByRole("button", { name: "Открыть папку Вертикальные" })).toBeVisible();
  const renamed = path.join(root, "Интервью", "Вертикальные");
  const renamedFirst = path.join(renamed, "Первый.vcut");
  expect(existsSync(first)).toBe(false);
  expect(readFileSync(renamedFirst)).toEqual(before);
  await next.getByRole("button", { name: "Открыть папку Вертикальные" }).click();
  await next.getByRole("button", { name: "Переименовать Первый.vcut" }).click();
  await next.getByLabel("Новое имя").fill("Монтаж");
  await next.getByRole("button", { name: "Сохранить имя" }).click();
  await expect(next.getByRole("button", { name: "Открыть файл Монтаж.vcut" })).toBeVisible();
  const renamedFile = path.join(renamed, "Монтаж.vcut");
  expect(readFileSync(renamedFile)).toEqual(before);
  expect(existsSync(renamedFirst)).toBe(false);

  // The actual project uses only relative fallbacks; all source files live
  // outside the project library. Recovery must be rebased with the canonical.
  const real = JSON.parse(readFileSync(state.workflowProjectPath, "utf8"));
  real.project.name = "Перенос медиа";
  const mediaBefore = real.project.media.map((item: {absolute_path: string; project_relative_path: string}) => {
    const sourcePath = item.absolute_path;
    item.project_relative_path = path.relative(renamed, sourcePath);
    item.absolute_path = path.join(renamed, "unavailable", path.basename(sourcePath));
    return { sourcePath, bytes: readFileSync(sourcePath) };
  });
  const relative = path.join(renamed, "Медиа.vcut");
  writeFileSync(relative, JSON.stringify(real));
  const recoveryDir = path.join(renamed, "recovery", real.project.id);
  mkdirSync(recoveryDir, {recursive: true});
  const recoveryName = "snapshot-" + String(real.revision + 1).padStart(20, "0") + "-123456.vcut";
  const recoverySource = path.join(recoveryDir, recoveryName);
  writeFileSync(recoverySource, JSON.stringify({...real, revision: real.revision + 1}));
  const recoveryBefore = readFileSync(recoverySource);
  const relativeBefore = readFileSync(relative);
  await next.getByRole("button", { name: "Обновить папку" }).click();
  await next.getByRole("button", { name: "Переместить Медиа.vcut" }).click();
  await next.getByRole("button", { name: "На уровень выше" }).click();
  await next.getByRole("button", { name: "Переместить сюда" }).click();
  await expect(next.getByRole("button", { name: "Открыть файл Медиа.vcut" })).toBeVisible();
  await expect(next.getByText("Проект перемещён.", {exact: false})).toBeVisible();
  const moved = path.join(root, "Интервью", "Медиа.vcut");
  expect(existsSync(relative)).toBe(false);
  expect(readFileSync(path.join(renamed, ".Медиа.vcut.moved-backup"))).toEqual(relativeBefore);
  expect(readFileSync(recoverySource)).toEqual(recoveryBefore);
  const movedDoc = JSON.parse(readFileSync(moved, "utf8"));
  expect(movedDoc.revision).toBe(real.revision);
  expect(movedDoc.project.id).toBe(real.project.id);
  expect(movedDoc.project.sequences).toEqual(real.project.sequences);
  const movedRecovery = JSON.parse(readFileSync(path.join(root, "Интервью", "recovery", real.project.id, recoveryName), "utf8"));
  expect(movedRecovery.revision).toBe(real.revision + 1);
  for (const [index, fixture] of mediaBefore.entries()) {
    expect(path.resolve(path.dirname(moved), movedDoc.project.media[index].project_relative_path)).toBe(path.resolve(fixture.sourcePath));
    expect(path.resolve(path.dirname(moved), movedRecovery.project.media[index].project_relative_path)).toBe(path.resolve(fixture.sourcePath));
    expect(readFileSync(fixture.sourcePath)).toEqual(fixture.bytes);
  }
  await next.getByRole("button", { name: "Открыть файл Медиа.vcut" }).click();
  await expect(next.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  const opened = await invokeTauri<{revision: number; project: {id: string}}>(next, "project_snapshot");
  expect(opened.project.id).toBe(real.project.id);
  expect(opened.revision).toBe(real.revision);
  // A real marker shortcut makes the project dirty; cancellation leaves it
  // open, Save on close writes the new revision and clears the Rust editor.
  await next.locator(".project-caption").click();
  await next.keyboard.press("m");
  await expect(next.locator(".project-caption")).toContainText("r" + (real.revision + 1));
  await next.getByRole("button", { name: "Главная", exact: true }).click();
  await next.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  const decision = next.getByRole("dialog", { name: "Несохранённые изменения" });
  await expect(decision).toBeVisible();
  await decision.getByRole("button", { name: "Отмена", exact: true }).click();
  await expect(next.getByRole("region", { name: "Текущий проект" })).toBeVisible();
  await next.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await decision.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(next.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);
  expect(JSON.parse(readFileSync(moved, "utf8")).revision).toBe(real.revision + 1);
  await next.getByRole("button", { name: "Открыть файл Медиа.vcut" }).click();
  await expect(next.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  await next.locator(".project-caption").click();
  await next.keyboard.press("m");
  await expect(next.locator(".project-caption")).toContainText("r" + (real.revision + 2));
  await next.getByRole("button", { name: "Главная", exact: true }).click();
  await next.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await decision.getByRole("button", { name: "Не сохранять", exact: true }).click();
  await expect(next.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);
  expect(JSON.parse(readFileSync(moved, "utf8")).revision).toBe(real.revision + 1);
  expect(readFileSync(media, "utf8")).toBe("immutable fixture");
});

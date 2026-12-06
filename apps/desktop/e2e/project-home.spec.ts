import { expect, test } from "@playwright/test";
import { mkdirSync, readFileSync, existsSync, renameSync, writeFileSync, readdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { connectTauri, invokeTauri, restartTauri } from "./tauri";

const runPicker = promisify(execFile);
const pickerScript = fileURLToPath(new URL("./native-file-picker.ps1", import.meta.url));
async function chooseNativeDialog(ownerPid: number, title: string, selectedPath?: string, expectMissingFolderRejection = false): Promise<void> {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", pickerScript,
    "-OwnerPid", String(ownerPid), "-Title", title];
  if (selectedPath === undefined) args.push("-Cancel");
  else args.push("-SelectedPath", selectedPath);
  if (expectMissingFolderRejection) args.push("-ExpectMissingFolderRejection");
  if (title === "Сохранить проект") args.push("-SaveDialog");
  try {
    const pending = runPicker("powershell.exe", args, { timeout: 20_000, windowsHide: true });
    // Windows PowerShell -File can wait indefinitely on a redirected, open stdin.
    // The driver accepts arguments only: signal EOF before awaiting its exit.
    pending.child.stdin?.end();
    const result = await pending;
    console.log("Native dialog:", result.stdout.trim());
  } catch (error) {
    const detail = error as Error & { stdout?: string; stderr?: string; killed?: boolean; signal?: string };
    throw new Error(`${detail.message}; killed=${detail.killed}; signal=${detail.signal}; stdout=${detail.stdout}; stderr=${detail.stderr}`);
  }
}

function chooseMissingProject(ownerPid: number, selectedPath?: string): Promise<void> {
  return chooseNativeDialog(ownerPid, "Найти перемещённый проект", selectedPath);
}

test("native home recovers a missing recent project through an explicit local path", async () => {
  test.setTimeout(60000);
  const initial = await connectTauri();
  await expect(initial.page.getByTestId("app-shell")).toBeVisible();
  const ready = await initial.page.getByRole("heading", { name: "Ваши проекты" }).isVisible()
    ? initial : await restartTauri(initial.state);
  const { page, state } = ready;
  const dir = path.join(path.dirname(state.projectPath), "recent-path-recovery");
  mkdirSync(dir);
  const old = path.join(dir, "Старый проект.vcut");
  const moved = path.join(dir, "Новый путь.vcut");
  const invalid = path.join(dir, "Повреждённый.vcut");
  const fixture = readFileSync(state.workflowProjectPath);
  const doc = JSON.parse(fixture.toString("utf8"));
  doc.project.name = "Восстановленный проект";
  const bytes = Buffer.from(JSON.stringify(doc));
  writeFileSync(old, bytes, { flag: "wx" });
  writeFileSync(invalid, "not a project", { flag: "wx" });
  const unrelated = { path: state.workflowProjectPath, name: "Другой проект", openedAt: 1, durationUs: 0 };
  const records = [{ path: old, name: "Старый проект", openedAt: 2, durationUs: 0 }, unrelated];
  await invokeTauri(page, "project_library_write_state", { key: "recent", json: JSON.stringify(records) });
  renameSync(old, moved);
  await page.reload();
  const readHistory = async (target: typeof page) => JSON.parse(await invokeTauri<string>(target, "project_library_read_state", { key: "recent" }));
  const find = page.getByRole("button", { name: "Указать путь: Старый проект" });
  await expect(find).toBeEnabled();
  await find.click();
  const input = page.getByRole("textbox", { name: "Новый путь недавнего проекта" });
  const submit = page.getByRole("button", { name: "Восстановить проект" });
  await input.fill("relative.vcut");
  await expect(submit).toBeDisabled();
  await input.fill(moved);
  await page.getByRole("button", { name: "Отмена восстановления проекта" }).click();
  expect(await readHistory(page)).toEqual(records);
  await find.click();
  await input.fill(invalid);
  await submit.click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(submit).toBeEnabled();
  expect(await readHistory(page)).toEqual(records);
  await input.fill(moved);
  await submit.click();
  await expect(page.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  expect((await invokeTauri<{project: {name: string}}>(page, "project_snapshot")).project.name).toBe("Восстановленный проект");
  const updated = await readHistory(page);
  expect(updated).toEqual([{ path: moved, name: "Восстановленный проект", openedAt: expect.any(Number), durationUs: expect.any(Number) }, unrelated]);
  expect(readFileSync(moved)).toEqual(bytes);
  expect(readFileSync(state.workflowProjectPath)).toEqual(fixture);
  await page.getByRole("button", { name: "Главная", exact: true }).click();
  await expect(page.getByRole("button", { name: "Открыть Восстановленный проект", exact: true })).toBeEnabled();
  const restarted = await restartTauri(state);
  await expect(restarted.page.getByRole("button", { name: "Открыть Восстановленный проект", exact: true })).toBeEnabled();
  expect(await readHistory(restarted.page)).toEqual(updated);
  expect(readFileSync(moved)).toEqual(bytes);
});

test("native home retargets a missing external reference through the editable path", async () => {
  test.setTimeout(60000);
  const initial = await connectTauri();
  await expect(initial.page.getByTestId("app-shell")).toBeVisible();
  const ready = await initial.page.getByRole("heading", { name: "Ваши проекты" }).isVisible()
    ? initial : await restartTauri(initial.state);
  const { page, state } = ready;
  const root = path.join(path.dirname(state.projectPath), "retarget-library");
  mkdirSync(root);
  const original = path.join(path.dirname(state.projectPath), "retarget-original.vcut");
  const moved = path.join(path.dirname(state.projectPath), "retarget-renamed.vcut");
  const invalid = path.join(path.dirname(state.projectPath), "retarget-invalid.vcut");
  const fixture = readFileSync(state.workflowProjectPath);
  const doc = JSON.parse(fixture.toString("utf8"));
  doc.project.name = "Восстановленный внешний проект";
  const bytes = Buffer.from(JSON.stringify(doc));
  writeFileSync(original, bytes, { flag: "wx" });
  writeFileSync(invalid, "not a project", { flag: "wx" });
  const location = { root, folders: [] };
  await invokeTauri(page, "project_library_write_state", { key: "location", json: JSON.stringify(location) });
  await invokeTauri(page, "project_library_add_reference", { ...location, targetPath: original });
  const sidecar = path.join(root, "retarget-original.vcut.zeter-link");
  const old = readFileSync(sidecar);
  renameSync(original, moved);
  await page.reload();
  const find = page.getByRole("button", { name: "Найти файл ссылки retarget-original.vcut" });
  await expect(find).toBeEnabled();
  await find.click();
  const input = page.getByRole("textbox", { name: "Новый путь проекта" });
  await input.fill(moved);
  await page.getByRole("button", { name: "Отмена восстановления ссылки" }).click();
  expect(readFileSync(sidecar)).toEqual(old);
  await find.click();
  await input.fill(invalid);
  await page.getByRole("button", { name: "Восстановить ссылку" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(readFileSync(sidecar)).toEqual(old);
  await input.fill(moved);
  await page.getByRole("button", { name: "Восстановить ссылку" }).click();
  await expect(page.getByText("Ссылка восстановлена. Исходный проект не изменён.")).toBeVisible();
  const link = page.getByRole("button", { name: "Открыть ссылку retarget-original.vcut" });
  await expect(link).toBeEnabled();
  expect(JSON.parse(readFileSync(sidecar, "utf8"))).toEqual({ version: 2, targetPath: moved, linkName: "retarget-original.vcut" });
  expect(readFileSync(moved)).toEqual(bytes);
  expect(readFileSync(state.workflowProjectPath)).toEqual(fixture);
  const restarted = await restartTauri(state);
  await expect(restarted.page.getByRole("button", { name: "Открыть ссылку retarget-original.vcut" })).toBeEnabled();
  await restarted.page.getByRole("button", { name: "Открыть ссылку retarget-original.vcut" }).click();
  await expect(restarted.page.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  expect((await invokeTauri<{project: {name: string}}>(restarted.page, "project_snapshot")).project.name).toBe("Восстановленный внешний проект");
  expect(readFileSync(moved)).toEqual(bytes);
  await restarted.page.getByRole("button", { name: "Главная", exact: true }).click();
  await restarted.page.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await restarted.page.getByRole("button", { name: "Убрать ссылку retarget-original.vcut" }).click();
  await expect(restarted.page.getByRole("button", { name: "Открыть ссылку retarget-original.vcut" })).toHaveCount(0);
  expect(existsSync(sidecar)).toBe(false);
  expect(readFileSync(moved)).toEqual(bytes);
});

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
  await invokeTauri(page, "project_library_write_state", {key: "recent", json: "[]"});
  await page.reload();
  const pickRoot = page.getByRole("button", { name: /^(Выбрать папку проектов|Сменить корневую папку)$/ });
  const readLocation = () => invokeTauri<string | null>(page, "project_library_read_state", { key: "location" });
  await expect(pickRoot).toBeEnabled();
  const priorLocation = await readLocation();
  await Promise.all([chooseNativeDialog(state.pid, "Выбрать корневую папку проектов"), pickRoot.click()]);
  await expect(pickRoot).toBeEnabled();
  expect(await readLocation()).toBe(priorLocation);
  const missing = path.join(root, "missing-native-root");
  expect(existsSync(missing)).toBe(false);
  await Promise.all([chooseNativeDialog(state.pid, "Выбрать корневую папку проектов", missing, true), pickRoot.click()]);
  await expect(pickRoot).toBeEnabled();
  expect(await readLocation()).toBe(priorLocation);
  expect(existsSync(missing)).toBe(false);
  await Promise.all([chooseNativeDialog(state.pid, "Выбрать корневую папку проектов", root), pickRoot.click()]);
  await expect.poll(async () => JSON.parse((await readLocation()) ?? "null")).toEqual({ root, folders: [] });
  await expect(page.getByLabel("Название новой папки")).toBeVisible();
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
  // Register an actual external project using the same native dialog as a user.
  const external = path.join(path.dirname(state.projectPath), "External.vcut");
  const externalDoc = JSON.parse(before.toString("utf8"));
  externalDoc.project.name = "Внешний";
  const externalBytes = Buffer.from(JSON.stringify(externalDoc));
  writeFileSync(external, externalBytes, { flag: "wx" });
  const externalReference = { root, folders: ["Интервью"], targetPath: external };
  const linkFile = path.join(root, "Интервью", "External.vcut.zeter-link");
  const add = page.getByRole("button", { name: "Добавить существующий проект" });
  const addTitle = "Добавить существующий проект (ссылка)";
  await expect(add).toBeEnabled();
  await Promise.all([chooseNativeDialog(state.pid, addTitle), add.click()]);
  await expect(add).toBeEnabled();
  expect(existsSync(linkFile)).toBe(false);
  const corruptExternal = path.join(path.dirname(state.projectPath), "External-invalid.vcut");
  writeFileSync(corruptExternal, "not a project", {flag: "wx"});
  await Promise.all([chooseNativeDialog(state.pid, addTitle, corruptExternal), add.click()]);
  await expect(page.getByRole("alert")).toBeVisible();
  expect(existsSync(path.join(root, "Интервью", "External-invalid.vcut.zeter-link"))).toBe(false);
  await expect(add).toBeEnabled();
  await Promise.all([chooseNativeDialog(state.pid, addTitle, external), add.click()]);
  await expect(page.getByRole("button", { name: "Открыть ссылку External.vcut" })).toBeEnabled();
  await expect(invokeTauri(page, "project_library_add_reference", externalReference)).rejects.toBeDefined();
  expect(existsSync(linkFile)).toBe(true);
  expect(readFileSync(external)).toEqual(externalBytes);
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

test("native media relink rechecks dirty project after failed Open", async () => {
  test.setTimeout(120000);
  const initial = await connectTauri();
  const { page, state } = await restartTauri(initial.state);
  const dir = path.join(path.dirname(state.projectPath), "stale-relink");
  mkdirSync(dir);
  const active = path.join(dir, "Active.vcut");
  const target = path.join(dir, "Target.vcut");
  const a = JSON.parse(readFileSync(state.projectPath, "utf8"));
  a.project.name = "Relink active";
  const b = JSON.parse(readFileSync(state.workflowProjectPath, "utf8"));
  b.project.id = randomUUID();
  b.project.name = "Relink target";
  const source = b.project.media[0].absolute_path as string;
  const sourceBefore = readFileSync(source);
  b.project.media[0].absolute_path = path.join(dir, "missing.mp4");
  b.project.media[0].project_relative_path = "missing.mp4";
  const targetBefore = Buffer.from(JSON.stringify(b));
  writeFileSync(active, JSON.stringify(a), { flag: "wx" });
  writeFileSync(target, targetBefore, { flag: "wx" });
  const readSnapshot = () => invokeTauri<{revision: number; project: {id: string; media: {absolute_path: string}[]}}>(page, "project_snapshot");
  const home = page.getByRole("button", { name: "Главная", exact: true });
  await invokeTauri(page, "project_library_write_state", { key: "recent", json: JSON.stringify([
    { path: active, name: a.project.name, openedAt: 1, durationUs: 0 },
  ]) });
  await page.reload();
  await page.getByRole("button", { name: "Открыть Relink active", exact: true }).click();
  await expect(home).toBeEnabled();
  await page.locator(".project-caption").click();
  await page.keyboard.press("m");
  await expect(page.locator(".project-caption")).toContainText("r" + (a.revision + 1));
  await page.keyboard.press("Control+s");
  await expect.poll(() => JSON.parse(readFileSync(active, "utf8")).revision).toBe(a.revision + 1);
  await expect(home).toBeEnabled();
  const activeBefore = readFileSync(active);
  await Promise.all([
    chooseNativeDialog(state.pid, "Открыть проект", target),
    page.getByRole("button", { name: "Open project", exact: true }).click(),
  ]);
  const relink = page.getByRole("button", { name: "Relink media", exact: true });
  await expect(relink).toBeVisible();
  expect((await readSnapshot()).project.id).toBe(a.project.id);
  await page.getByRole("button", { name: "Отменить", exact: true }).click();
  await expect(page.locator(".project-caption")).toContainText("r" + (a.revision + 2));
  const edited = await readSnapshot();
  const decision = page.getByRole("dialog", { name: "Несохранённые изменения" });
  const undo = page.locator(".toolbar-actions button").filter({ hasText: /^Отменить$/ });
  const redo = page.locator(".toolbar-actions button").filter({ hasText: /^Повторить$/ });
  await Promise.all([chooseNativeDialog(state.pid, "Указать исходный файл", source), relink.click()]);
  await expect(decision).toBeVisible();
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
  await expect(page.locator(".workspace-grid")).toHaveAttribute("inert", "");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+y");
  await page.keyboard.press("m");
  expect(await readSnapshot()).toEqual(edited);
  await decision.getByRole("button", { name: "Отмена", exact: true }).click();
  await expect(decision).toHaveCount(0);
  await expect(undo).toBeEnabled();
  await expect(redo).toBeEnabled();
  await expect(page.locator(".workspace-grid")).not.toHaveAttribute("inert", "");
  expect(await readSnapshot()).toEqual(edited);
  expect(readFileSync(active)).toEqual(activeBefore);
  expect(readFileSync(target)).toEqual(targetBefore);
  await Promise.all([chooseNativeDialog(state.pid, "Указать исходный файл", source), relink.click()]);
  await expect(decision).toBeVisible();
  await decision.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(home).toBeEnabled();
  const recovered = await readSnapshot();
  await expect(undo).toBeEnabled();
  await expect(redo).toBeEnabled();
  await expect(page.locator(".workspace-grid")).not.toHaveAttribute("inert", "");
  expect(recovered.project.id).toBe(b.project.id);
  expect(path.resolve(recovered.project.media[0].absolute_path)).toBe(path.resolve(source));
  expect(JSON.parse(readFileSync(active, "utf8")).revision).toBe(edited.revision);
  expect(readFileSync(target)).toEqual(targetBefore);
  await page.keyboard.press("Control+s");
  await expect.poll(() => JSON.parse(readFileSync(target, "utf8")).project.media[0].absolute_path).toBe(recovered.project.media[0].absolute_path);
  expect(readFileSync(source)).toEqual(sourceBefore);
});

test("native GUI persists and relocates a project beyond Windows MAX_PATH", async () => {
  test.setTimeout(120000);
  const initial = await connectTauri();
  const ready = await initial.page.getByRole("heading", { name: "Ваши проекты" }).isVisible()
    ? initial : await restartTauri(initial.state);
  const { page, state } = ready;
  const root = path.join(path.dirname(state.projectPath), "long-path-" + randomUUID().slice(0, 8));
  mkdirSync(root);
  const name = "Монтаж 🎬";
  const folders: string[] = [];
  let parent = root;
  // Keep the destination over MAX_PATH even after moving up one level.
  while (path.join(parent, name + ".vcut").length < 320) {
    const folder = "Вложенная папка " + (folders.length + 1) + " с пробелами";
    folders.push(folder);
    parent = path.join(parent, folder);
  }
  expect(folders.length).toBeGreaterThan(1);
  expect(folders.length).toBeLessThan(16);
  mkdirSync(parent, { recursive: true });
  const original = path.join(parent, name + ".vcut");
  expect(original.length).toBeGreaterThan(260);
  console.log("Project UTF-16 length:", original.length);

  const pickRoot = page.getByRole("button", { name: /^(Выбрать папку проектов|Сменить корневую папку)$/ });
  const home = page.getByRole("button", { name: "Главная", exact: true });
  const readSnapshot = () => invokeTauri<import("../src/generated/ipc").ProjectSnapshotDto>(page, "project_snapshot");
  const readDoc = (file: string) => {
    const doc = JSON.parse(readFileSync(file, "utf8")) as import("../src/generated/ipc").ProjectSnapshotDto & { schema_version: number };
    expect(doc.schema_version).toBe(2);
    return { revision: doc.revision, project: doc.project };
  };
  const readHash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  await Promise.all([chooseNativeDialog(state.pid, "Выбрать корневую папку проектов", root), pickRoot.click()]);
  for (const folder of folders) {
    await page.getByRole("button", { name: "Открыть папку " + folder, exact: true }).click();
  }
  await page.getByLabel("Название проекта в папке").fill(name);
  await page.getByRole("button", { name: "Создать .vcut в папке", exact: true }).click();
  await expect(home).toBeEnabled();
  const created = await readSnapshot();
  expect(created.project.name).toBe(name);
  expect(readDoc(original).project.id).toBe(created.project.id);
  const source = path.join(state.mediaDir, "synthetic-1080p.mp4");
  const sourceHash = readHash(source);
  const importButton = page.getByRole("button", { name: "Импорт", exact: true });
  await Promise.all([chooseNativeDialog(state.pid, "Импорт файлов", source), importButton.click()]);
  await expect(importButton).toBeEnabled();
  await expect.poll(async () => (await readSnapshot()).project.media.length).toBe(1);
  await expect.poll(async () => (await readSnapshot()).project.sequences[0].tracks.flatMap(track => track.clips).length).toBeGreaterThan(0);
  const imported = await readSnapshot();
  expect(readHash(imported.project.media[0].absolute_path)).toBe(sourceHash);

  await page.locator(".project-caption").click();
  await page.keyboard.press("m");
  await expect.poll(async () => (await readSnapshot()).revision).toBe(imported.revision + 1);
  const edited = await readSnapshot();
  expect(edited.project.sequences[0].markers).toHaveLength(imported.project.sequences[0].markers.length + 1);
  await page.getByRole("button", { name: "Отменить", exact: true }).click();
  await expect.poll(async () => (await readSnapshot()).revision).toBe(edited.revision + 1);
  expect((await readSnapshot()).project).toEqual(imported.project);
  await page.getByRole("button", { name: "Повторить", exact: true }).click();
  await expect.poll(async () => (await readSnapshot()).revision).toBe(edited.revision + 2);
  const redone = await readSnapshot();
  expect(redone.project).toEqual(edited.project);
  await page.getByRole("button", { name: "Save project", exact: true }).click();
  await expect.poll(() => readDoc(original).revision).toBe(redone.revision);
  const savedBytes = readFileSync(original);
  expect(readDoc(original).project).toEqual(redone.project);

  await home.click();
  await page.getByLabel("Название проекта в папке").fill(name);
  await page.getByRole("button", { name: "Создать .vcut в папке", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(readFileSync(original)).toEqual(savedBytes);
  await page.getByRole("button", { name: "Продолжить текущий проект" }).click();
  await expect(home).toBeEnabled();
  expect(await readSnapshot()).toEqual(redone);
  await home.click();
  await page.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await expect(page.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);
  await page.getByRole("button", { name: "Открыть файл " + name + ".vcut", exact: true }).click();
  await expect(home).toBeEnabled();
  expect(await readSnapshot()).toEqual(redone);
  await home.click();
  await page.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await expect(page.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);

  const renamedName = "Монтаж итог 🎬";
  await page.getByRole("button", { name: "Переименовать " + name + ".vcut", exact: true }).click();
  await page.getByLabel("Новое имя").fill(renamedName);
  await page.getByRole("button", { name: "Сохранить имя", exact: true }).click();
  const renamed = path.join(parent, renamedName + ".vcut");
  await expect(page.getByRole("button", { name: "Открыть файл " + renamedName + ".vcut", exact: true })).toBeVisible();
  expect(existsSync(original)).toBe(false);
  expect(readFileSync(renamed)).toEqual(savedBytes);

  await page.getByRole("button", { name: "Переместить " + renamedName + ".vcut", exact: true }).click();
  await page.getByRole("button", { name: "На уровень выше" }).click();
  await page.getByRole("button", { name: "Переместить сюда" }).click();
  const moved = path.join(path.dirname(parent), renamedName + ".vcut");
  expect(moved.length).toBeGreaterThan(260);
  await expect(page.getByRole("button", { name: "Открыть файл " + renamedName + ".vcut", exact: true })).toBeVisible();
  await expect(page.getByText("Проект перемещён.", { exact: false })).toBeVisible();
  expect(existsSync(renamed)).toBe(false);
  const movedDoc = readDoc(moved);
  expect(movedDoc.revision).toBe(redone.revision);
  expect(movedDoc.project.id).toBe(redone.project.id);
  expect(movedDoc.project.sequences).toEqual(redone.project.sequences);
  expect(readHash(movedDoc.project.media[0].absolute_path)).toBe(sourceHash);
  await page.getByRole("button", { name: "Открыть файл " + renamedName + ".vcut", exact: true }).click();
  await expect(home).toBeEnabled();
  expect(await readSnapshot()).toEqual(movedDoc);
  expect(readHash(source)).toBe(sourceHash);
  for (const dir of [parent, path.dirname(parent)]) {
    expect(readdirSync(dir).filter(entry => /\.tmp-\d+-\d+$/.test(entry))).toEqual([]);
  }
  // A real write failure on an owned fixture must preserve the dirty editor
  // and the previously saved bytes. Restore the canonical path even on failure.
  await page.locator(".project-caption").click();
  await page.keyboard.press("m");
  await expect.poll(async () => (await readSnapshot()).revision).toBe(movedDoc.revision + 1);
  const dirty = await readSnapshot();
  const canonicalBefore = readFileSync(moved);
  const held = moved + ".qa-held";
  expect(existsSync(held)).toBe(false);
  renameSync(moved, held);
  try {
    mkdirSync(moved);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.getByRole("button", { name: "Save project", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    expect(await readSnapshot()).toEqual(dirty);
    expect(readFileSync(held)).toEqual(canonicalBefore);
    expect(readdirSync(moved)).toEqual([]);
    expect(readdirSync(path.dirname(moved)).filter(entry => /\.tmp-\d+-\d+$/.test(entry))).toEqual([]);
  } finally {
    if (existsSync(moved)) rmdirSync(moved);
    renameSync(held, moved);
  }
  expect(readFileSync(moved)).toEqual(canonicalBefore);
  await page.getByRole("button", { name: "Save project", exact: true }).click();
  await expect.poll(() => readDoc(moved).revision).toBe(dirty.revision);
  expect(readDoc(moved)).toEqual(dirty);
  expect(readHash(source)).toBe(sourceHash);
  await home.click();
  await page.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await expect(page.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);
  await page.getByRole("button", { name: "Открыть файл " + renamedName + ".vcut", exact: true }).click();
  await expect(home).toBeEnabled();
  expect(await readSnapshot()).toEqual(dirty);

  // The application currently exposes recovery commands through IPC, not
  // an automatic snapshot/recovery UI. Keep this evidence explicitly separate.
  await test.step("IPC recovery on the long path (not a GUI recovery flow)", async () => {
    await page.locator(".project-caption").click();
    await page.keyboard.press("m");
    await expect.poll(async () => (await readSnapshot()).revision).toBe(dirty.revision + 1);
    const unsaved = await readSnapshot();
    const saved = readFileSync(moved);
    type Recovery = { path: string; revision: number; created_at_ms: number };
    const recoveryRoot = path.dirname(moved);
    const written = await invokeTauri<Recovery>(page, "write_recovery_snapshot", {
      projectDir: recoveryRoot, nowMs: Date.now(),
    });
    expect(written.path.length).toBeGreaterThan(260);
    expect(written.revision).toBe(unsaved.revision);
    expect(readDoc(written.path)).toEqual(unsaved);
    expect(readFileSync(moved)).toEqual(saved);
    await home.click();
    await page.getByRole("button", { name: "Закрыть проект", exact: true }).click();
    await page.getByRole("dialog", { name: "Несохранённые изменения" })
      .getByRole("button", { name: "Не сохранять", exact: true }).click();
    await expect(page.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);
    await page.getByRole("button", { name: "Открыть файл " + renamedName + ".vcut", exact: true }).click();
    await expect(home).toBeEnabled();
    expect(await readSnapshot()).toEqual(dirty);
    const candidates = await invokeTauri<Recovery[]>(page, "get_recovery_candidates", { projectDir: recoveryRoot });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].revision).toBe(unsaved.revision);
    const recovered = await invokeTauri<import("../src/generated/ipc").ProjectSnapshotDto>(page,
      "project_open_recovery", { canonicalPath: moved, recoveryPath: candidates[0].path });
    expect(recovered).toEqual(unsaved);
    expect(readFileSync(moved)).toEqual(saved);
    const receipt = await invokeTauri<import("../src/generated/ipc").ProjectSnapshotDto>(page, "project_save", { path: moved });
    expect(receipt).toEqual(unsaved);
    expect(readDoc(moved)).toEqual(unsaved);
    expect(readHash(source)).toBe(sourceHash);
    expect(readdirSync(path.dirname(written.path)).filter(entry => /\.tmp-\d+-\d+$/.test(entry))).toEqual([]);
  });
  const restarted = await restartTauri(state);
  await expect(restarted.page.getByRole("heading", { name: "Ваши проекты" })).toBeVisible();
  await restarted.page.getByRole("button", { name: "Открыть файл " + renamedName + ".vcut", exact: true }).click();
  await expect(restarted.page.getByRole("button", { name: "Главная", exact: true })).toBeEnabled();
  expect(await invokeTauri(restarted.page, "project_snapshot")).toEqual(readDoc(moved));
  expect(readHash(source)).toBe(sourceHash);
  await restarted.page.getByRole("button", { name: "Главная", exact: true }).click();
  await restarted.page.getByRole("button", { name: "Закрыть проект", exact: true }).click();
  await expect(restarted.page.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);

});


test("native file pickers save and reopen a project beyond Windows MAX_PATH", async () => {
  test.setTimeout(120000);
  const initial = await connectTauri();
  const ready = await initial.page.getByRole("heading", { name: "Ваши проекты" }).isVisible()
    ? initial : await restartTauri(initial.state);
  const { page, state } = ready;
  let parent = path.join(path.dirname(state.projectPath), "direct-long-path-" + randomUUID().slice(0, 8));
  while (path.join(parent, "Монтаж 🎬.vcut").length < 320) {
    parent = path.join(parent, "Вложенная папка с пробелами");
  }
  mkdirSync(parent, { recursive: true });
  const file = path.join(parent, "Монтаж 🎬.vcut");
  expect(file.length).toBeGreaterThan(260);
  console.log("Direct picker project UTF-16 length:", file.length);
  const snapshot = () => invokeTauri<import("../src/generated/ipc").ProjectSnapshotDto>(page, "project_snapshot");
  const home = page.getByRole("button", { name: "Главная", exact: true });
  const save = page.getByRole("button", { name: "Save project", exact: true });
  const open = page.getByRole("button", { name: "Открыть проект", exact: true });
  const readDoc = (filePath: string) => {
    const doc = JSON.parse(readFileSync(filePath, "utf8"));
    expect(doc.schema_version).toBe(2);
    return { project: doc.project, revision: doc.revision };
  };
  const close = async () => {
    await home.click();
    await page.getByRole("button", { name: "Закрыть проект", exact: true }).click();
    await expect(page.getByRole("region", { name: "Текущий проект" })).toHaveCount(0);
  };
  await page.getByLabel("Название проекта", { exact: true }).fill("Direct picker long path");
  await page.getByRole("button", { name: "Создать проект", exact: true }).click();
  await expect(home).toBeEnabled();
  const source = path.join(state.mediaDir, "synthetic-1080p.mp4");
  const sourceHash = createHash("sha256").update(readFileSync(source)).digest("hex");
  await Promise.all([
    chooseNativeDialog(state.pid, "Импорт файлов", source),
    page.getByRole("button", { name: "Импорт", exact: true }).click(),
  ]);
  await expect.poll(async () => (await snapshot()).project.media.length).toBe(1);
  await expect.poll(async () => (await snapshot()).project.sequences[0].tracks.flatMap(track => track.clips).length).toBeGreaterThan(0);
  const imported = await snapshot();
  // The native Edit readback alone does not establish the shell selection.
  // Observe the actual response and backend request, without mocking either.
  const saveSelection = page.waitForResponse(response =>
    response.request().method() === "POST" &&
    decodeURIComponent(new URL(response.url()).pathname) === "/plugin:dialog|save");
  const saveReceipt = page.waitForResponse(response =>
    response.request().method() === "POST" &&
    new URL(response.url()).pathname === "/project_save");
  const [selection, receipt] = await Promise.all([
    saveSelection, saveReceipt, chooseNativeDialog(state.pid, "Сохранить проект", file), save.click(),
  ]);
  expect(selection.ok()).toBe(true);
  const selected: unknown = await selection.json();
  // Windows can return the same absolute drive path in verbatim form.
  expect([file, "\\\\?\\" + file], "actual native Save dialog selection").toContain(selected);
  expect(receipt.request().postDataJSON(), "actual Rust save destination").toEqual({ path: selected });
  expect(receipt.ok()).toBe(true);
  await expect.poll(() => existsSync(file)).toBe(true);
  await expect.poll(() => readDoc(file)).toEqual(imported);
  await expect(home).toBeEnabled();
  await close();
  await Promise.all([chooseNativeDialog(state.pid, "Открыть проект", file), open.click()]);
  await expect(home).toBeEnabled();
  expect(await snapshot()).toEqual(imported);
  await page.locator(".project-caption").click();
  await page.keyboard.press("m");
  await expect.poll(async () => (await snapshot()).revision).toBe(imported.revision + 1);
  const edited = await snapshot();
  await save.click();
  await expect.poll(() => readDoc(file)).toEqual(edited);
  await expect(home).toBeEnabled();
  await close();
  await Promise.all([chooseNativeDialog(state.pid, "Открыть проект", file), open.click()]);
  await expect(home).toBeEnabled();
  expect(await snapshot()).toEqual(edited);
  expect(createHash("sha256").update(readFileSync(source)).digest("hex")).toBe(sourceHash);
  expect(readdirSync(parent)).toEqual(["Монтаж 🎬.vcut"]);
  await close();

  // A file can be renamed externally to a legal component longer than the
  // Project Home's 100-character project-name limit. Exercise that real input
  // via the system picker, not by bypassing frontend IPC.
  const maximumName = "я".repeat(245) + "🎬abc.vcut";
  expect(maximumName.length).toBe(255);
  const maximumFile = path.join(parent, maximumName);
  renameSync(file, maximumFile);
  expect(existsSync(file)).toBe(false);
  expect(readDoc(maximumFile)).toEqual(edited);
  console.log("Maximum filename UTF-16 length:", maximumName.length, "full path:", maximumFile.length);
  await Promise.all([chooseNativeDialog(state.pid, "Открыть проект", maximumFile), open.click()]);
  await expect(home).toBeEnabled();
  expect(await snapshot()).toEqual(edited);
  await page.locator(".project-caption").click();
  await page.keyboard.press("m");
  await expect.poll(async () => (await snapshot()).revision).toBe(edited.revision + 1);
  const maximumEdited = await snapshot();
  await save.click();
  await expect.poll(() => readDoc(maximumFile)).toEqual(maximumEdited);
  await expect(home).toBeEnabled();
  await close();
  await Promise.all([chooseNativeDialog(state.pid, "Открыть проект", maximumFile), open.click()]);
  await expect(home).toBeEnabled();
  expect(await snapshot()).toEqual(maximumEdited);
  expect(createHash("sha256").update(readFileSync(source)).digest("hex")).toBe(sourceHash);
  expect(readdirSync(parent)).toEqual([maximumName]);
  await close();

});

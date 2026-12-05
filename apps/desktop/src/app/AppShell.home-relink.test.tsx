import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell";
import { projectLibrary } from "./projectLibraryClient";
import { ipcClient } from "../ipc/client";
import { createProjectStore } from "../state/projectStore";
import { createTransientStore } from "../state/transientStore";

const picker = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: picker, save: vi.fn() }));
vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  isTauri: () => true,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));

const oldPath = "C:\\Projects\\Old.vcut";
const newPath = "D:\\Moved\\New.vcut";
const unrelated = { path: "C:\\Projects\\Other.vcut", name: "Other", openedAt: 1, durationUs: 0 };
const oldRecord = { path: oldPath, name: "Old", openedAt: 2, durationUs: 0 };
const snapshot = {
  revision: 3,
  project: { id: "moved-project", name: "Moved", settings: {
    default_sequence_width: 1920, default_sequence_height: 1080, default_sequence_fps: 30,
  }, media: [], sequences: [] },
};

// jsdom does not implement native dialog showModal/close; keep the actual
// React dialog and its choices, shim only the browser's open state.
const dialogMethods = ["showModal", "close"] as const;
const dialogDescriptors = dialogMethods.map(name => Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name));
beforeEach(() => {
  for (const name of dialogMethods) {
    if (typeof HTMLDialogElement.prototype[name] !== "function") {
      Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true,
        value(this: HTMLDialogElement) { this.toggleAttribute("open", name === "showModal"); },
      });
    }
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  picker.mockReset();
  dialogMethods.forEach((name, i) => {
    const descriptor = dialogDescriptors[i];
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  });
});

describe("Home missing project recovery", () => {
  async function setup() {
    vi.spyOn(projectLibrary, "readState").mockImplementation(async key =>
      key === "recent" ? JSON.stringify([oldRecord, unrelated]) : null);
    vi.spyOn(projectLibrary, "inspect").mockResolvedValue([
      { path: oldPath, status: "missing", sizeBytes: null, modifiedMs: null },
    ]);
    const write = vi.spyOn(projectLibrary, "writeState").mockResolvedValue(undefined);
    vi.spyOn(ipcClient, "projectSnapshot").mockRejectedValue(new Error("No active project"));
    const open = vi.spyOn(ipcClient, "projectOpen");
    const store = createProjectStore();
    render(<AppShell showProjectHome projectStore={store} transientStore={createTransientStore()} />);
    const button = await screen.findByRole("button", { name: "Найти файл: Old" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    return { button, open, write, store };
  }

  it("replaces only the missing history entry after a successful validated Open", async () => {
    const { button, open, write, store } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(open).toHaveBeenCalledWith(newPath);
    const [key, json] = write.mock.calls[0];
    expect(key).toBe("recent");
    expect(JSON.parse(json)).toEqual([
      { path: newPath, name: "Moved", openedAt: expect.any(Number), durationUs: 0 }, unrelated,
    ]);
    expect(store.getState().snapshot).toEqual(snapshot);
  });

  it("recovers a missing recent project from an explicitly entered path without invoking the picker", async () => {
    const { open, write, store } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Указать путь: Old" }));
    const input = screen.getByRole("textbox", { name: "Новый путь недавнего проекта" });
    for (const invalid of ["relative.vcut", "C:\\Projects\\wrong.mp4", "https://example.com/a.vcut", "C:\\Projects\\a.vcut:alternate.vcut"]) {
      fireEvent.change(input, { target: { value: invalid } });
      expect((screen.getByRole("button", { name: "Восстановить проект" }) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.change(input, { target: { value: newPath } });
    fireEvent.click(screen.getByRole("button", { name: "Отмена восстановления проекта" }));
    expect(open).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Указать путь: Old" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Новый путь недавнего проекта" }), { target: { value: newPath } });
    open.mockRejectedValueOnce(new Error("Invalid project"));
    fireEvent.click(screen.getByRole("button", { name: "Восстановить проект" }));
    await screen.findByRole("alert");
    expect(write).not.toHaveBeenCalled();
    expect(store.getState().snapshot).toBeNull();
    const retry = screen.getByRole("button", { name: "Восстановить проект" });
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(retry);
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(open.mock.calls).toEqual([[newPath], [newPath]]);
    expect(picker).not.toHaveBeenCalled();
    expect(JSON.parse(write.mock.calls[0][1])).toEqual([
      { path: newPath, name: "Moved", openedAt: expect.any(Number), durationUs: 0 }, unrelated,
    ]);
    expect(store.getState().snapshot).toEqual(snapshot);
  });

  it("keeps the previous history entry on cancellation", async () => {
    const { button, open, write } = await setup();
    picker.mockResolvedValueOnce(null);
    fireEvent.click(button);
    await waitFor(() => expect(picker).toHaveBeenCalledOnce());
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(open).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps the previous history entry and active state on invalid replacement", async () => {
    const { button, open, write, store } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockRejectedValueOnce(new Error("Invalid project"));
    fireEvent.click(button);
    await screen.findByRole("alert");
    expect(open).toHaveBeenCalledWith(newPath);
    expect(write).not.toHaveBeenCalled();
    expect(store.getState().snapshot).toBeNull();
    expect(screen.getByRole("button", { name: "Найти файл: Old" })).toBeTruthy();
  });
  it("defers history replacement until missing media recovery succeeds", async () => {
    const { button, open, write, store } = await setup();
    const mediaPath = "D:\\Moved\\clip.mp4";
    picker.mockResolvedValueOnce(newPath).mockResolvedValueOnce(mediaPath);
    open.mockRejectedValueOnce({ category: "Project", code: "missing_media",
      message: "Missing media", retryable: true, technical_detail: "fixture",
      component: "application", operation: "project_open", request_id: null, job_id: null });
    const relink = vi.spyOn(ipcClient, "projectOpenWithRelink").mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const action = await screen.findByRole("button", { name: "Relink media" });
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(action);
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(relink).toHaveBeenCalledWith(newPath, mediaPath);
    expect(JSON.parse(write.mock.calls[0][1])).toEqual([
      { path: newPath, name: "Moved", openedAt: expect.any(Number), durationUs: 0 }, unrelated,
    ]);
    expect(store.getState().snapshot).toEqual(snapshot);
  });

  it("serializes keyboard Save with project switching", async () => {
    const { button, open } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const home = await screen.findByRole("button", { name: /^Главная$/ });
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
    picker.mockClear();
    picker.mockResolvedValue(null);
    let finish!: (value: typeof snapshot) => void;
    const save = vi.spyOn(ipcClient, "projectSave").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(save).toHaveBeenCalledWith(newPath);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Open project" }));
      expect(picker).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      finish(snapshot);
    }
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    await waitFor(() => expect(picker).toHaveBeenCalledOnce());
  });


  it.each(["before retry", "during replacement picker"] as const)("asks again after the active project changed %s", async (when) => {
    const { button, open, store, write } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const home = await screen.findByRole("button", { name: /^Главная$/ });
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));

    const target = "C:\\Projects\\Recovery.vcut";
    const media = "D:\\Moved\\clip.mp4";
    const edited = { ...snapshot, revision: 4, project: { ...snapshot.project, name: "Edited" } };
    const recovered = { ...snapshot, revision: 1, project: { ...snapshot.project, id: "recovered-project", name: "Recovered" } };
    picker.mockResolvedValueOnce(target);
    let finishPicker!: (value: string) => void;
    if (when === "during replacement picker") {
      picker.mockImplementationOnce(() => new Promise(resolve => { finishPicker = resolve; }));
    } else picker.mockResolvedValueOnce(media);
    picker.mockResolvedValueOnce(media);
    open.mockRejectedValueOnce({ category: "Project", code: "missing_media",
      message: "Missing media", retryable: true, technical_detail: "fixture",
      component: "application", operation: "project_open", request_id: null, job_id: null });
    const relink = vi.spyOn(ipcClient, "projectOpenWithRelink").mockResolvedValue(recovered);
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    const action = await screen.findByRole("button", { name: "Relink media" });

    vi.spyOn(ipcClient, "undo").mockResolvedValue({ request_id: "undo-after-failed-open", revision: 4, changed_entities: [] });
    vi.spyOn(ipcClient, "projectSnapshot").mockResolvedValue(edited);
    if (when === "during replacement picker") {
      fireEvent.click(action);
      await waitFor(() => expect(picker).toHaveBeenCalledTimes(3));
    }
    fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await waitFor(() => expect(store.getState().snapshot).toEqual(edited));
    write.mockClear();

    if (when === "during replacement picker") finishPicker(media);
    else fireEvent.click(action);
    const confirmation = await screen.findByRole("dialog", { name: "Несохранённые изменения" });
    expect(confirmation.textContent).toContain("Edited");
    expect(relink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(store.getState().snapshot).toEqual(edited);
    expect(write).not.toHaveBeenCalled();

    fireEvent.click(action);
    const retryConfirmation = await screen.findByRole("dialog", { name: "Несохранённые изменения" });
    const save = vi.spyOn(ipcClient, "projectSave").mockResolvedValue(edited);
    if (when === "during replacement picker") {
      fireEvent.click(within(retryConfirmation).getByRole("button", { name: "Сохранить" }));
      await waitFor(() => expect(save).toHaveBeenCalledWith(newPath));
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Не сохранять" }));
      expect(save).not.toHaveBeenCalled();
    }
    await waitFor(() => expect(relink).toHaveBeenCalledWith(target, media));
    await waitFor(() => expect(store.getState().snapshot).toEqual(recovered));
  });

  it.each(["open", "relink"] as const)("does not send editor Undo/Redo during an authorized %s", async (operation) => {
    const { button, open, store } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const home = await screen.findByRole("button", { name: /^Главная$/ });
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));

    const target = "C:\\Projects\\Recovery.vcut";
    const media = "D:\\Moved\\clip.mp4";
    const recovered = { ...snapshot, project: { ...snapshot.project, id: "another-project", name: "Another" } };
    picker.mockResolvedValueOnce(target);
    let finish!: (value: typeof snapshot) => void;
    if (operation === "open") {
      open.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      fireEvent.click(screen.getByRole("button", { name: "Open project" }));
      await waitFor(() => expect(open).toHaveBeenLastCalledWith(target));
    } else {
      picker.mockResolvedValueOnce(media);
      open.mockRejectedValueOnce({ category: "Project", code: "missing_media",
        message: "Missing media", retryable: true, technical_detail: "fixture",
        component: "application", operation: "project_open", request_id: null, job_id: null });
      fireEvent.click(screen.getByRole("button", { name: "Open project" }));
      const action = await screen.findByRole("button", { name: "Relink media" });
      const relink = vi.spyOn(ipcClient, "projectOpenWithRelink").mockImplementation(() =>
        new Promise(resolve => { finish = resolve; }));
      fireEvent.click(action);
      await waitFor(() => expect(relink).toHaveBeenCalledWith(target, media));
    }
    const edited = { ...snapshot, revision: 4 };
    const undo = vi.spyOn(ipcClient, "undo").mockResolvedValue({ request_id: "undo", revision: 4, changed_entities: [] });
    const redo = vi.spyOn(ipcClient, "redo").mockResolvedValue({ request_id: "redo", revision: 4, changed_entities: [] });
    vi.spyOn(ipcClient, "projectSnapshot").mockResolvedValue(edited);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
      fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
      expect(undo).not.toHaveBeenCalled();
      expect(redo).not.toHaveBeenCalled();
    } finally { finish(recovered); }
    await waitFor(() => expect(store.getState().snapshot).toEqual(recovered));
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
    const after = { ...recovered, revision: 4 };
    vi.mocked(ipcClient.projectSnapshot).mockResolvedValue(after);
    fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await waitFor(() => expect(store.getState().snapshot).toEqual(after));
    expect(undo).toHaveBeenCalledOnce();
  });

  it("refuses to open another project while media probing is still in flight", async () => {
    const { button, open, store } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const home = await screen.findByRole("button", { name: /^Главная$/ });
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
    const result = { request_id: "import", revision: 4, changed_entities: [] };
    const edited = { ...snapshot, revision: 4 };
    let finish!: (value: typeof result) => void;
    const importing = vi.spyOn(ipcClient, "importMediaPath").mockImplementation(() =>
      new Promise(resolve => { finish = resolve; }));
    vi.spyOn(ipcClient, "projectSnapshot").mockResolvedValue(edited);
    picker.mockResolvedValueOnce(["D:\\Moved\\clip.mp4"]);
    fireEvent.click(screen.getByRole("button", { name: "Импорт" }));
    await waitFor(() => expect(importing).toHaveBeenCalledOnce());
    try {
      picker.mockResolvedValueOnce("C:\\Projects\\Other.vcut");
      fireEvent.click(screen.getByRole("button", { name: "Open project" }));
      await screen.findByText("Дождитесь завершения изменения проекта и повторите действие.");
      expect(open).toHaveBeenCalledTimes(1);
    } finally { finish(result); }
    await waitFor(() => expect(store.getState().snapshot).toEqual(edited));
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
    picker.mockResolvedValueOnce("C:\\Projects\\Other.vcut");
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    const confirmation = await screen.findByRole("dialog", { name: "Несохранённые изменения" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Отмена" }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("refuses a switch while Undo is still awaiting its first Rust reply", async () => {
    const { button, open, store } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const home = await screen.findByRole("button", { name: /^Главная$/ });
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
    const edited = { ...snapshot, revision: 4 };
    const result = { request_id: "undo", revision: 4, changed_entities: [] };
    let finish!: (value: typeof result) => void;
    const undo = vi.spyOn(ipcClient, "undo").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    vi.spyOn(ipcClient, "projectSnapshot").mockResolvedValue(edited);
    const target = "C:\\Projects\\Another.vcut";
    const another = { ...snapshot, project: { ...snapshot.project, id: "another-project", name: "Another" } };
    picker.mockResolvedValue(target);
    open.mockResolvedValue(another);
    fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    expect(undo).toHaveBeenCalledOnce();
    try {
      fireEvent.click(screen.getByRole("button", { name: "Open project" }));
      await waitFor(() => expect(picker).toHaveBeenCalledTimes(2));
      await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
      expect(open).toHaveBeenCalledTimes(1);
    } finally { finish(result); }
    await waitFor(() => expect(store.getState().snapshot).toEqual(edited));
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    const confirmation = await screen.findByRole("dialog", { name: "Несохранённые изменения" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Отмена" }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("serializes editor media recovery with keyboard Save and project switching", async () => {
    const { button, open, store } = await setup();
    picker.mockResolvedValueOnce(newPath);
    open.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const home = await screen.findByRole("button", { name: /^Главная$/ });
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));

    const target = "C:\\Projects\\Recovery.vcut";
    const media = "D:\\Moved\\clip.mp4";
    const recovered = { ...snapshot, revision: 1, project: { ...snapshot.project, id: "recovered-project", name: "Recovered" } };
    picker.mockResolvedValueOnce(target).mockResolvedValueOnce(media);
    open.mockRejectedValueOnce({ category: "Project", code: "missing_media",
      message: "Missing media", retryable: true, technical_detail: "fixture",
      component: "application", operation: "project_open", request_id: null, job_id: null });
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    const action = await screen.findByRole("button", { name: "Relink media" });
    await waitFor(() => expect(picker).toHaveBeenCalledTimes(2));
    let finish!: (value: typeof snapshot) => void;
    const relink = vi.spyOn(ipcClient, "projectOpenWithRelink").mockImplementation(() =>
      new Promise(resolve => { finish = resolve; }));
    const save = vi.spyOn(ipcClient, "projectSave").mockResolvedValue(snapshot);
    fireEvent.click(action);
    await waitFor(() => expect(relink).toHaveBeenCalledWith(target, media));
    try {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      expect(save).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Open project" }));
      expect(picker).toHaveBeenCalledTimes(3);
      expect(open).toHaveBeenCalledTimes(2);
    } finally { finish(recovered); }
    await waitFor(() => expect(store.getState().snapshot).toEqual(recovered));
    await waitFor(() => expect((home as HTMLButtonElement).disabled).toBe(false));
    save.mockResolvedValueOnce(recovered);
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await waitFor(() => expect(save).toHaveBeenCalledWith(target));
  });
});

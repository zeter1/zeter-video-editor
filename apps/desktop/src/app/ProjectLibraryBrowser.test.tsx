import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectLibraryBrowser } from "./ProjectLibraryBrowser";
import { projectLibrary } from "./projectLibraryClient";

const picker = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: picker }));

afterEach(() => {
  vi.restoreAllMocks();
  picker.mockReset();
});

const location = { root: "C:\\Library", folders: ["Interviews"] };
const target = "D:\\Footage\\Interview.vcut";

describe("library project references", () => {
  it("adds an existing project as a reference without opening it, and opens/removes only the reference", async () => {
    const onOpenProject = vi.fn();
    const onCreateProject = vi.fn();
    const onRelocate = vi.fn();
    vi.spyOn(projectLibrary, "readState").mockResolvedValue(JSON.stringify(location));
    const list = vi.spyOn(projectLibrary, "list").mockResolvedValueOnce({ entries: [], truncated: false })
      .mockResolvedValueOnce({ entries: [{
        name: "Interview.vcut", path: "C:\\Library\\Interviews\\Interview.vcut.zeter-link",
        kind: "reference", sizeBytes: 150, modifiedMs: 1, targetPath: target, status: "available",
      }], truncated: false }).mockResolvedValue({ entries: [], truncated: false });
    // These are the existing native boundary's new reference operations.
    const add = vi.spyOn(projectLibrary, "addReference").mockResolvedValue(undefined);
    const remove = vi.spyOn(projectLibrary, "removeReference").mockResolvedValue(undefined);
    picker.mockResolvedValueOnce(target);
    render(<ProjectLibraryBrowser busy={false} onOpenProject={onOpenProject}
      onCreateProject={onCreateProject} onRelocate={onRelocate} />);
    const addButton = await screen.findByRole("button", { name: "Добавить существующий проект" });
    await waitFor(() => expect((addButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(addButton);
    await waitFor(() => expect(add).toHaveBeenCalledWith(location, target));
    expect(onOpenProject).not.toHaveBeenCalled();
    const open = await screen.findByRole("button", { name: "Открыть ссылку Interview.vcut" });
    fireEvent.click(open);
    expect(onOpenProject).toHaveBeenCalledWith(target);
    fireEvent.click(screen.getByRole("button", { name: "Убрать ссылку Interview.vcut" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(location, "Interview.vcut"));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(onCreateProject).not.toHaveBeenCalled();
    expect(onRelocate).not.toHaveBeenCalled();
  });

  it("offers a recover action only on missing references", async () => {
    vi.spyOn(projectLibrary, "readState").mockResolvedValue(JSON.stringify(location));
    vi.spyOn(projectLibrary, "list").mockResolvedValue({ entries: [{
      name: "Interview.vcut", path: "C:\\Library\\Interviews\\Interview.vcut.zeter-link",
      kind: "reference", sizeBytes: null, modifiedMs: null, targetPath: target, status: "missing",
    }], truncated: false });
    render(<ProjectLibraryBrowser busy={false} onOpenProject={vi.fn()} onCreateProject={vi.fn()} onRelocate={vi.fn()} />);
    const recover = await screen.findByRole("button", { name: "Найти файл ссылки Interview.vcut" });
    fireEvent.click(recover);
    expect(screen.getByRole("textbox", { name: "Новый путь проекта" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Отмена восстановления ссылки" }));
    expect(screen.queryByRole("textbox", { name: "Новый путь проекта" })).toBeNull();
  });

  it("keeps the old reference on picker cancel and failed validation, then opens the recovered target", async () => {
    const moved = "D:\\Moved\\Renamed.vcut";
    const missing = { name: "Interview.vcut", path: "C:\\Library\\Interviews\\Interview.vcut.zeter-link",
      kind: "reference" as const, sizeBytes: null, modifiedMs: null, targetPath: target, status: "missing" as const };
    const available = { ...missing, targetPath: moved, status: "available" as const };
    vi.spyOn(projectLibrary, "readState").mockResolvedValue(JSON.stringify(location));
    vi.spyOn(projectLibrary, "list").mockResolvedValueOnce({ entries: [missing], truncated: false })
      .mockResolvedValue({ entries: [available], truncated: false });
    const retarget = vi.spyOn(projectLibrary, "retargetReference")
      .mockRejectedValueOnce("Неверный проект").mockResolvedValueOnce(undefined);
    const open = vi.fn();
    picker.mockResolvedValueOnce(null).mockResolvedValueOnce(moved);
    render(<ProjectLibraryBrowser busy={false} onOpenProject={open} onCreateProject={vi.fn()} onRelocate={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Найти файл ссылки Interview.vcut" }));
    const field = screen.getByRole("textbox", { name: "Новый путь проекта" }) as HTMLInputElement;
    const browse = screen.getByRole("button", { name: "Выбрать файл…" });
    fireEvent.click(browse);
    await waitFor(() => expect(picker).toHaveBeenCalledOnce());
    await waitFor(() => expect((browse as HTMLButtonElement).disabled).toBe(false));
    expect(field.value).toBe("");
    expect(retarget).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "D:\\invalid.vcut" } });
    fireEvent.click(screen.getByRole("button", { name: "Восстановить ссылку" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Неверный проект");
    expect(retarget).toHaveBeenCalledWith(location, "Interview.vcut", target, "D:\\invalid.vcut");
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(browse);
    await waitFor(() => expect(field.value).toBe(moved));
    await waitFor(() => expect((browse as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Восстановить ссылку" }));
    await waitFor(() => expect(retarget).toHaveBeenLastCalledWith(location, "Interview.vcut", target, moved));
    const restored = await screen.findByRole("button", { name: "Открыть ссылку Interview.vcut" });
    await waitFor(() => expect((restored as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("button", { name: "Найти файл ссылки Interview.vcut" })).toBeNull();
    fireEvent.click(restored);
    expect(open).toHaveBeenCalledWith(moved);
  });

  it("does not add anything when the picker is cancelled", async () => {
    vi.spyOn(projectLibrary, "readState").mockResolvedValue(JSON.stringify(location));
    vi.spyOn(projectLibrary, "list").mockResolvedValue({ entries: [], truncated: false });
    const add = vi.spyOn(projectLibrary, "addReference").mockResolvedValue(undefined);
    picker.mockResolvedValueOnce(null);
    render(<ProjectLibraryBrowser busy={false} onOpenProject={vi.fn()} onCreateProject={vi.fn()} onRelocate={vi.fn()} />);
    const button = await screen.findByRole("button", { name: "Добавить существующий проект" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(picker).toHaveBeenCalledOnce());
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(add).not.toHaveBeenCalled();
  });
});

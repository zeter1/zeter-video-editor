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

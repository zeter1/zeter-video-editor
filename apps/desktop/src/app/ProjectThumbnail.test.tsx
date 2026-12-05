import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectThumbnail } from "./ProjectThumbnail";
import { projectLibrary } from "./projectLibraryClient";

let intersect: (visible: boolean) => void;
class Observer {
  constructor(callback: IntersectionObserverCallback) {
    intersect = visible => callback([{ isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  observe() {}
  disconnect() {}
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe("project source-frame thumbnail", () => {
  it("requests only when visible, renders actual returned bytes, and hides stale frames", async () => {
    vi.stubGlobal("IntersectionObserver", Observer);
    const thumbnail = vi.spyOn(projectLibrary, "thumbnail").mockResolvedValue([255,216,255,1,255,217]);
    const { rerender } = render(<ProjectThumbnail path={"C:\\One.vcut"} generation="1" fallback="VCUT" />);
    expect(thumbnail).not.toHaveBeenCalled();
    act(() => intersect(true));
    await waitFor(() => expect(thumbnail).toHaveBeenCalledWith("C:\\One.vcut"));
    await waitFor(() => expect(screen.getByTestId("project-source-thumbnail").getAttribute("src")).toMatch(/^data:image\/jpeg;base64,/));
    rerender(<ProjectThumbnail path={undefined} generation="2" fallback="VCUT" />);
    expect(screen.queryByTestId("project-source-thumbnail")).toBeNull();
    expect(screen.getByText("VCUT")).toBeTruthy();
  });

  it("keeps a neutral placeholder for unavailable media", async () => {
    vi.stubGlobal("IntersectionObserver", Observer);
    const thumbnail = vi.spyOn(projectLibrary, "thumbnail").mockResolvedValue(null);
    render(<ProjectThumbnail path={"C:\\Missing.vcut"} generation="1" fallback="VCUT" />);
    act(() => intersect(true));
    await waitFor(() => expect(thumbnail).toHaveBeenCalledOnce());
    expect(screen.getByText("VCUT")).toBeTruthy();
    expect(screen.queryByTestId("project-source-thumbnail")).toBeNull();
  });
});

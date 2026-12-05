import { describe, expect, it } from "vitest";
import { readRecentProjects, rememberRecentProject, removeRecentProject, replaceMissingRecentProject, relocateRecentProjects, selectRecentProjects, type RecentProject } from "./recentProjects";

const item = (name: string, openedAt: number): RecentProject => ({
  path: "C:\\Projects\\" + name + ".vcut", name, openedAt, durationUs: 1500000,
});

describe("recent project history", () => {
  it("accepts only bounded, valid local vcut records and recovers from malformed storage", () => {
    expect(readRecentProjects("{broken")).toEqual([]);
    const a = item("Interview", 3);
    expect(readRecentProjects(JSON.stringify([a, {...a, path: "https://example.com/a.vcut"}, {...a, durationUs: -1}, {...a, path: "relative.vcut"}, null]))).toEqual([a]);
    expect(readRecentProjects(JSON.stringify(Array.from({length: 80}, (_, i) => item(String(i), i))))).toHaveLength(40);
  });
  it("refreshes only the matching path and removes history without touching other records", () => {
    const a = item("A", 1), b = item("B", 2);
    const updated = {...a, name: "Renamed", openedAt: 3};
    expect(rememberRecentProject([b,a], updated)).toEqual([updated,b]);
    expect(removeRecentProject([updated,b], a.path)).toEqual([b]);
  });
  it("rewrites only the relocated path or folder descendants without refreshing access timestamps", () => {
    const a = {...item("A", 1), path: "C:\\Projects\\Old\\A.vcut"};
    const b = {...item("B", 2), path: "C:\\Projects\\Old-other\\B.vcut"};
    expect(relocateRecentProjects([a,b], "c:/projects/old", "C:\\Projects\\New", true)).toEqual([
      {...a, path: "C:\\Projects\\New\\A.vcut"}, b,
    ]);
    expect(relocateRecentProjects([a,b], a.path, "C:\\Projects\\A.vcut", false)).toEqual([
      {...a, path: "C:\\Projects\\A.vcut"}, b,
    ]);
  });
  it("filters by title or path and sorts by title or last successful access", () => {
    const a = item("Альфа", 1), b = item("Бета", 2);
    expect(selectRecentProjects([a,b], "бЕТ", "recent")).toEqual([b]);
    expect(selectRecentProjects([a,b], "projects", "recent")).toEqual([b,a]);
    expect(selectRecentProjects([b,a], "", "name")).toEqual([a,b]);
  });
  it("replaces a validated missing path without duplicate Windows aliases or unrelated changes", () => {
    const old = item("Old", 1), existing = item("New", 2), unrelated = item("Other", 3);
    const replacement = {...existing, path: "c:/projects/new.vcut", openedAt: 4};
    expect(replaceMissingRecentProject([old, existing, unrelated], "c:/projects/old.vcut", replacement)).toEqual([replacement, unrelated]);
    expect(replaceMissingRecentProject([old, existing, unrelated], old.path, {...replacement, path: "invalid"})).toEqual([old, existing, unrelated]);
  });
});

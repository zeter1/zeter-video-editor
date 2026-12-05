import type { ProjectSnapshotDto } from "../generated/ipc";

export const RECENT_PROJECTS_KEY = "zeter.recent-projects.v1";
const MAX_RECENTS = 40;
const MAX_STORAGE_LENGTH = 200_000;

export interface RecentProject {
  path: string;
  name: string;
  openedAt: number;
  durationUs: number;
}

export type RecentSort = "recent" | "name";

function validRecord(value: unknown): RecentProject | null {
  if (!value || typeof value !== "object") return null;
  const { path, name, openedAt, durationUs } = value as Partial<RecentProject>;
  if (typeof path !== "string" || path.length > 4096 ||
      !/^[a-z]:[\\/]/i.test(path) || !/\.vcut$/i.test(path) ||
      /[\x00-\x1f]/.test(path) ||
      typeof name !== "string" || !name.trim() || name.length > 400 ||
      typeof openedAt !== "number" || !Number.isSafeInteger(openedAt) || openedAt < 0 ||
      typeof durationUs !== "number" || !Number.isSafeInteger(durationUs) || durationUs < 0) return null;
  return { path, name, openedAt, durationUs };
}

export function readRecentProjects(raw: string | null): RecentProject[] {
  if (!raw || raw.length > MAX_STORAGE_LENGTH) return [];
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    const records: RecentProject[] = [];
    for (const value of values) {
      const record = validRecord(value);
      if (record && !records.some(item => item.path === record.path)) records.push(record);
      if (records.length === MAX_RECENTS) break;
    }
    return records;
  } catch {
    return [];
  }
}

export function rememberRecentProject(records: readonly RecentProject[], value: RecentProject): RecentProject[] {
  const valid = validRecord(value);
  return valid ? [valid, ...records.filter(item => item.path !== valid.path)].slice(0, MAX_RECENTS) : [...records];
}

// Replace only after the selected project has been validated and opened.
// A rejected history record must not remove the original entry.
export function replaceMissingRecentProject(records: readonly RecentProject[], oldPath: string, value: RecentProject): RecentProject[] {
  const valid = validRecord(value);
  if (!valid) return [...records];
  const key = (path: string) => path.replace(/\//g, "\\").toLowerCase();
  return [valid, ...records.filter(item => key(item.path) !== key(oldPath) && key(item.path) !== key(valid.path))].slice(0, MAX_RECENTS);
}

export function removeRecentProject(records: readonly RecentProject[], path: string): RecentProject[] {
  return records.filter(item => item.path !== path);
}

// Paths in the Windows library are case-insensitive. Match complete path
// components so renaming "Interview" never rewrites "Interview-old".
export function relocatedPath(path: string, oldPath: string, newPath: string, folder: boolean): string {
  const normalize = (value: string) => value.replace(/\//g, "\\").replace(/\\+$/, "");
  const source = normalize(oldPath);
  const original = normalize(path);
  const key = original.toLowerCase(), sourceKey = source.toLowerCase();
  if (key === sourceKey) return newPath;
  if (folder && key.startsWith(sourceKey + "\\")) return normalize(newPath) + original.slice(source.length);
  return path;
}

export function relocateRecentProjects(records: readonly RecentProject[], oldPath: string, newPath: string, folder: boolean): RecentProject[] {
  const seen = new Set<string>();
  const result: RecentProject[] = [];
  for (const record of records) {
    const path = relocatedPath(record.path, oldPath, newPath, folder);
    const key = path.replace(/\//g, "\\").toLowerCase();
    if (!seen.has(key)) {
      result.push(path === record.path ? record : { ...record, path });
      seen.add(key);
    }
  }
  return result;
}

export function selectRecentProjects(records: readonly RecentProject[], query: string, sort: RecentSort): RecentProject[] {
  const needle = query.trim().toLocaleLowerCase("ru");
  return records.filter(item => !needle ||
    item.name.toLocaleLowerCase("ru").includes(needle) ||
    item.path.toLocaleLowerCase("ru").includes(needle))
    .sort((a, b) => sort === "name" ? a.name.localeCompare(b.name, "ru") : b.openedAt - a.openedAt);
}

export function recentFromSnapshot(path: string, snapshot: ProjectSnapshotDto, openedAt = Date.now()): RecentProject {
  // A project may contain multiple sequences: report the longest, not a sum
  // that would incorrectly suggest one contiguous movie.
  let durationUs = 0;
  for (const sequence of snapshot.project.sequences) {
    for (const track of sequence.tracks)
      for (const clip of track.clips) durationUs = Math.max(durationUs, clip.timeline_end);
    for (const subtitle of sequence.subtitle_segments) durationUs = Math.max(durationUs, subtitle.end);
  }
  return { path, name: snapshot.project.name, openedAt, durationUs };
}

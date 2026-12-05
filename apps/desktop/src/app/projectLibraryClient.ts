import { invoke } from "@tauri-apps/api/core";
import type { ProjectSnapshotDto } from "../generated/ipc";

export interface LibraryLocation { root: string; folders: string[] }
export interface LibraryEntry {
  name: string;
  path: string;
  kind: "folder" | "project";
  sizeBytes: number | null;
  modifiedMs: number | null;
}
export interface FileInfo {
  path: string;
  status: "available" | "missing" | "unavailable";
  sizeBytes: number | null;
  modifiedMs: number | null;
}
export interface LibraryListing { entries: LibraryEntry[]; truncated: boolean }
export interface CreatedProject { path: string; snapshot: ProjectSnapshotDto }

export const LIBRARY_LOCATION_KEY = "zeter.project-library.v1";

export function loadLibraryLocation(raw: string | null): LibraryLocation | null {
  if (!raw || raw.length > 10000) return null;
  try {
    const value = JSON.parse(raw) as Partial<LibraryLocation> | null;
    if (!value || typeof value.root !== "string" || !value.root || value.root.length > 4096 ||
        !Array.isArray(value.folders) || value.folders.length > 16 ||
        !value.folders.every(name => typeof name === "string" && name.length <= 200)) return null;
    return { root: value.root, folders: value.folders };
  } catch { return null; }
}

export const projectLibrary = {
  list: (location: LibraryLocation) => invoke<LibraryListing>("project_library_list", { ...location }),
  createFolder: (location: LibraryLocation, name: string) => invoke<void>("project_library_create_folder", { ...location, name }),
  createProject: (location: LibraryLocation, name: string) => invoke<CreatedProject>("project_library_create_project", { ...location, name }),
  inspect: (paths: string[]) => invoke<FileInfo[]>("project_library_inspect", { paths }),
  readState: (key: "location" | "recent") => invoke<string | null>("project_library_read_state", { key }),
  writeState: (key: "location" | "recent", json: string) => invoke<void>("project_library_write_state", { key, json }),
};

export function fileSize(bytes: number | null): string {
  if (bytes === null) return "Размер неизвестен";
  if (bytes < 1024) return bytes + " Б";
  const units = ["КБ", "МБ", "ГБ"];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return size.toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + " " + units[unit];
}

export function libraryError(error: unknown): string {
  return typeof error === "string" && error.length <= 300 ? error : "Не удалось выполнить операцию с библиотекой.";
}

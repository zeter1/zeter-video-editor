import { invoke } from "@tauri-apps/api/core";
import type { ProjectSnapshotDto } from "../generated/ipc";

export interface LibraryLocation { root: string; folders: string[] }
export interface LibraryEntry {
  name: string;
  path: string;
  kind: "folder" | "project" | "reference";
  targetPath?: string;
  status?: FileInfo["status"];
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
export interface RelocateRequest {
  root: string;
  sourceFolders: string[];
  sourceName: string;
  destinationFolders: string[];
  newName: string;
  folder: boolean;
}
export interface Relocation { oldPath: string; newPath: string; folder: boolean; backupPath: string | null }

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
  addReference: (location: LibraryLocation, targetPath: string) => invoke<void>("project_library_add_reference", { ...location, targetPath }),
  retargetReference: (location: LibraryLocation, name: string, expectedTarget: string, targetPath: string) => invoke<void>("project_library_retarget_reference", { ...location, name, expectedTarget, targetPath }),
  removeReference: (location: LibraryLocation, name: string) => invoke<void>("project_library_remove_reference", { ...location, name }),
  createProject: (location: LibraryLocation, name: string) => invoke<CreatedProject>("project_library_create_project", { ...location, name }),
  thumbnail: (path: string) => invoke<number[] | null>("project_library_thumbnail", { path }),
  inspect: (paths: string[]) => invoke<FileInfo[]>("project_library_inspect", { paths }),
  relocate: (request: RelocateRequest) => invoke<Relocation>("project_library_relocate", { request }),
  close: (expectedProjectId: string, expectedRevision: number) => invoke<void>("project_library_close", { expectedProjectId, expectedRevision }),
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
  const message = error instanceof Error ? error.message : error;
  return typeof message === "string" && message.length <= 300 ? message : "Не удалось выполнить операцию с библиотекой.";
}

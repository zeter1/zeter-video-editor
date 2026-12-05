import { useEffect, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { fileSize, libraryError, loadLibraryLocation, projectLibrary,
  type LibraryListing, type LibraryLocation } from "./projectLibraryClient";

interface Props {
  busy: boolean;
  onOpenProject: (path: string) => void;
  onCreateProject: (location: LibraryLocation, name: string) => void;
}

export function ProjectLibraryBrowser({ busy, onOpenProject, onCreateProject }: Props) {
  const [location, setLocation] = useState<LibraryLocation | null>(null);
  const [locationReady, setLocationReady] = useState(false);
  const [listing, setListing] = useState<LibraryListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [mutation, setMutation] = useState(false);
  const mutationRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"name" | "modified">("name");
  const [folderName, setFolderName] = useState("");
  const [projectName, setProjectName] = useState("");
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void projectLibrary.readState("location").then(raw => {
      if (!cancelled) setLocation(loadLibraryLocation(raw));
    }).catch(() => {
      if (!cancelled) setStorageWarning(true);
    }).finally(() => { if (!cancelled) setLocationReady(true); });
    return () => { cancelled = true; };
  }, []);

  async function navigate(next: LibraryLocation): Promise<void> {
    setListing(null);
    setError(null);
    try { await projectLibrary.writeState("location", JSON.stringify(next)); setStorageWarning(false); }
    catch { setStorageWarning(true); }
    setLocation(next);
    setQuery("");
  }

  async function selectLocation(next: LibraryLocation): Promise<void> {
    if (busy || mutationRef.current) return;
    mutationRef.current = true;
    setMutation(true);
    try { await navigate(next); }
    finally { mutationRef.current = false; setMutation(false); }
  }

  useEffect(() => {
    if (!location) return;
    let cancelled = false;
    setLoading(true);
    setListing(null);
    setError(null);
    void projectLibrary.list(location).then(result => {
      if (!cancelled) setListing(result);
    }).catch(error => {
      if (!cancelled) setError(libraryError(error));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [location, refresh]);

  async function pickRoot(): Promise<void> {
    if (busy || mutationRef.current) return;
    mutationRef.current = true;
    setMutation(true);
    try {
      const root = await openDialog({ title: "Выбрать корневую папку проектов", directory: true, multiple: false });
      if (typeof root === "string") await navigate({ root, folders: [] });
    } catch { setError("Не удалось выбрать корневую папку."); }
    finally { mutationRef.current = false; setMutation(false); }
  }

  async function createFolder(): Promise<void> {
    if (!location || !listing || busy || mutationRef.current || !folderName.trim()) return;
    mutationRef.current = true;
    setMutation(true);
    setError(null);
    try {
      await projectLibrary.createFolder(location, folderName.trim());
      setFolderName("");
      setRefresh(value => value + 1);
    } catch (error) { setError(libraryError(error)); }
    finally { mutationRef.current = false; setMutation(false); }
  }

  const disabled = busy || mutation || !locationReady;
  const needle = query.trim().toLocaleLowerCase("ru");
  const entries = (listing?.entries ?? []).filter(entry => !needle || entry.name.toLocaleLowerCase("ru").includes(needle))
    .sort((a, b) => a.kind === b.kind
      ? sort === "modified" ? (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0) || a.name.localeCompare(b.name, "ru")
        : a.name.localeCompare(b.name, "ru")
      : a.kind === "folder" ? -1 : 1);

  return <section className="project-library" aria-label="Библиотека проектов">
    <div className="project-home-list-heading">
      <h2>Папки проектов</h2>
      <button type="button" disabled={disabled} onClick={() => void pickRoot()}>
        {location ? "Сменить корневую папку" : "Выбрать папку проектов"}
      </button>
    </div>
    {!location ? <p>Выберите локальный каталог, в котором будут храниться проекты и вложенные папки.</p> : <>
      <nav className="project-library-breadcrumb" aria-label="Путь библиотеки">
        <button type="button" disabled={disabled} onClick={() => void selectLocation({ root: location.root, folders: [] })} title={location.root}>Корень</button>
        {location.folders.map((name, index) => <span key={index}>
          <span aria-hidden="true"> / </span>
          <button type="button" disabled={disabled} onClick={() => void selectLocation({ root: location.root, folders: location.folders.slice(0, index + 1) })}>{name}</button>
        </span>)}
        {location.folders.length > 0 && <button type="button" disabled={disabled} onClick={() => void selectLocation({ root: location.root, folders: location.folders.slice(0,-1) })}>На уровень выше</button>}
      </nav>
      <p className="project-library-path" title={location.root}>{location.root}</p>
      {storageWarning && <p role="status">Не удалось сохранить выбранную папку между запусками.</p>}
      <div className="project-library-tools">
        <form onSubmit={event => { event.preventDefault(); void createFolder(); }}>
          <input aria-label="Название новой папки" placeholder="Название папки" maxLength={100} value={folderName} onChange={event => setFolderName(event.target.value)} />
          <button type="submit" disabled={disabled || loading || !listing || !folderName.trim()}>Новая папка</button>
        </form>
        <form onSubmit={event => { event.preventDefault(); if (!disabled && !loading && listing && projectName.trim()) onCreateProject(location, projectName.trim()); }}>
          <input aria-label="Название проекта в папке" placeholder="Название проекта" maxLength={100} value={projectName} onChange={event => setProjectName(event.target.value)} />
          <button type="submit" disabled={disabled || loading || !listing || !projectName.trim()}>Создать .vcut в папке</button>
        </form>
      </div>
      <div className="project-home-filters project-library-filters">
        <input aria-label="Поиск в папке" placeholder="Поиск в текущей папке" value={query} onChange={event => setQuery(event.target.value)} />
        <select aria-label="Сортировка в папке" value={sort} onChange={event => setSort(event.target.value as "name" | "modified")}><option value="name">По названию</option><option value="modified">По изменению</option></select>
        <button type="button" disabled={disabled || loading} onClick={() => setRefresh(value => value + 1)}>Обновить папку</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {loading ? <p role="status">Загрузка папки…</p> : listing && <>
        {listing.truncated && <p role="status">Показано не всё содержимое: предел чтения — 1000 записей. Выберите более узкую папку.</p>}
        {entries.length === 0 ? <p className="project-home-empty">В этой папке нет подходящих проектов или папок.</p> : <ul className="project-home-list">
          {entries.map(entry => <li key={entry.path} className="project-home-card">
            <button type="button" className="project-home-open-card" disabled={disabled} aria-label={entry.kind === "folder" ? "Открыть папку " + entry.name : "Открыть файл " + entry.name}
              onClick={() => entry.kind === "folder" ? void selectLocation({ root: location.root, folders: [...location.folders, entry.name] }) : onOpenProject(entry.path)}>
              <span className="project-home-thumb" aria-hidden="true">{entry.kind === "folder" ? "ПАПКА" : "VCUT"}</span>
              <span className="project-home-card-details"><strong>{entry.name}</strong>
                <small>{entry.kind === "folder" ? "Папка" : fileSize(entry.sizeBytes)}
                  {entry.modifiedMs !== null ? " · " + new Date(entry.modifiedMs).toLocaleString("ru-RU") : ""}</small>
              </span>
            </button>
          </li>)}
        </ul>}
      </>}
    </>}
  </section>;
}

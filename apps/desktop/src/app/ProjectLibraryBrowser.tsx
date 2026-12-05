import { useEffect, useRef, useState } from "react";
import { ProjectThumbnail } from "./ProjectThumbnail";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { fileSize, libraryError, loadLibraryLocation, projectLibrary,
  type LibraryEntry, type LibraryListing, type LibraryLocation, type RelocateRequest, type Relocation } from "./projectLibraryClient";

interface Props {
  busy: boolean;
  onOpenProject: (path: string) => void;
  onCreateProject: (location: LibraryLocation, name: string) => void;
  onRelocate: (request: RelocateRequest) => Promise<Relocation>;
}

export function ProjectLibraryBrowser({ busy, onOpenProject, onCreateProject, onRelocate }: Props) {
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
  const [renaming, setRenaming] = useState<LibraryEntry | null>(null);
  const [renameName, setRenameName] = useState("");
  const [moving, setMoving] = useState<{ entry: LibraryEntry; from: LibraryLocation } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [retargeting, setRetargeting] = useState<LibraryEntry | null>(null);
  const [targetDraft, setTargetDraft] = useState("");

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
    setRenaming(null);
    setRetargeting(null);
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

  async function addReference(): Promise<void> {
    if (!location || !listing || busy || mutationRef.current || moving) return;
    mutationRef.current = true;
    setMutation(true);
    setError(null);
    setNotice(null);
    try {
      const target = await openDialog({ title: "Добавить существующий проект (ссылка)", multiple: false,
        filters: [{ name: "Проект Zeter", extensions: ["vcut"] }] });
      if (typeof target !== "string") return;
      await projectLibrary.addReference(location, target);
      setNotice("Ссылка добавлена. Исходный проект остался на месте.");
      setRefresh(value => value + 1);
    } catch (error) { setError(libraryError(error)); }
    finally { mutationRef.current = false; setMutation(false); }
  }

  async function removeReference(entry: LibraryEntry): Promise<void> {
    if (!location || busy || mutationRef.current || entry.kind !== "reference") return;
    mutationRef.current = true;
    setMutation(true);
    setError(null);
    setNotice(null);
    try {
      await projectLibrary.removeReference(location, entry.name);
      setNotice("Ссылка убрана. Исходный проект не удалён.");
      setRefresh(value => value + 1);
    } catch (error) { setError(libraryError(error)); }
    finally { mutationRef.current = false; setMutation(false); }
  }

  function startRetarget(entry: LibraryEntry): void {
    setRenaming(null);
    setError(null);
    setNotice(null);
    setRetargeting(entry);
    setTargetDraft("");
  }

  async function chooseRetargetPath(): Promise<void> {
    if (!retargeting || busy || mutationRef.current) return;
    mutationRef.current = true;
    setMutation(true);
    try {
      const target = await openDialog({ title: "Найти внешний проект", multiple: false,
        filters: [{ name: "Проект Zeter", extensions: ["vcut"] }] });
      if (typeof target === "string") setTargetDraft(target);
    } catch (error) { setError(libraryError(error)); }
    finally { mutationRef.current = false; setMutation(false); }
  }

  async function submitRetarget(): Promise<void> {
    if (!location || !retargeting?.targetPath || !targetDraft.trim() || busy || mutationRef.current || loading || !listing) return;
    mutationRef.current = true;
    setMutation(true);
    setError(null);
    setNotice(null);
    try {
      await projectLibrary.retargetReference(location, retargeting.name, retargeting.targetPath, targetDraft.trim());
      setRetargeting(null);
      setTargetDraft("");
      setNotice("Ссылка восстановлена. Исходный проект не изменён.");
      setRefresh(value => value + 1);
    } catch (error) { setError(libraryError(error)); }
    finally { mutationRef.current = false; setMutation(false); }
  }

  function startRename(entry: LibraryEntry): void {
    setRetargeting(null);
    setError(null);
    setNotice(null);
    setRenaming(entry);
    setRenameName(entry.kind === "project" ? entry.name.replace(/\.vcut$/i, "") : entry.name);
  }

  async function relocate(entry: LibraryEntry, from: LibraryLocation, destination: LibraryLocation, newName: string): Promise<void> {
    if (busy || mutationRef.current || !newName.trim()) return;
    mutationRef.current = true;
    setMutation(true);
    setError(null);
    setNotice(null);
    try {
      const result = await onRelocate({ root: from.root, sourceFolders: from.folders,
        sourceName: entry.name, destinationFolders: destination.folders, newName: newName.trim(),
        folder: entry.kind === "folder" });
      setRenaming(null);
      setMoving(null);
      setNotice(result.backupPath
        ? "Проект перемещён. Исходная резервная копия сохранена: " + result.backupPath
        : "Имя изменено. Содержимое проекта сохранено.");
      setRefresh(value => value + 1);
    } catch (error) {
      setError(libraryError(error));
    } finally { mutationRef.current = false; setMutation(false); }
  }

  const disabled = busy || mutation || !locationReady;
  const sameDestination = !!moving && !!location &&
    JSON.stringify(moving.from.folders) === JSON.stringify(location.folders);
  const needle = query.trim().toLocaleLowerCase("ru");
  const entries = (listing?.entries ?? []).filter(entry => !needle || (entry.name + " " + (entry.targetPath ?? "")).toLocaleLowerCase("ru").includes(needle))
    .sort((a, b) => (a.kind === "folder") === (b.kind === "folder")
      ? sort === "modified" ? (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0) || a.name.localeCompare(b.name, "ru")
        : a.name.localeCompare(b.name, "ru")
      : a.kind === "folder" ? -1 : 1);

  return <section className="project-library" aria-label="Библиотека проектов">
    <div className="project-home-list-heading">
      <h2>Папки проектов</h2>
      <button type="button" disabled={disabled || !!moving} onClick={() => void pickRoot()}>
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
      {moving && <section className="project-library-move" aria-label="Перемещение проекта">
        <strong>Переместить {moving.entry.name}</strong>
        <p>Откройте папку назначения. Исходные медиа останутся на месте; резервная копия проекта будет сохранена.</p>
        <button type="button" disabled={disabled || loading || !listing || sameDestination}
          onClick={() => void relocate(moving.entry, moving.from, location, moving.entry.name.replace(/\.vcut$/i, ""))}>Переместить сюда</button>
        <button type="button" disabled={disabled} onClick={() => { setMoving(null); setError(null); }}>Отменить перемещение</button>
      </section>}
      {notice && <p role="status" className="project-library-notice">{notice}</p>}
      {retargeting && <form className="project-library-recover" aria-label="Восстановление внешней ссылки"
        onSubmit={event => { event.preventDefault(); void submitRetarget(); }}>
        <strong>Восстановить {retargeting.name}</strong>
        <p>Прежний путь: {retargeting.targetPath}</p>
        <label>Новый путь проекта<input aria-label="Новый путь проекта" value={targetDraft} maxLength={4096}
          disabled={disabled} onChange={event => setTargetDraft(event.target.value)} placeholder="C:\\Projects\\Project.vcut" autoFocus /></label>
        <div>
          <button type="button" disabled={disabled} onClick={() => void chooseRetargetPath()}>Выбрать файл…</button>
          <button type="submit" disabled={disabled || loading || !listing || !targetDraft.trim()}>Восстановить ссылку</button>
          <button type="button" aria-label="Отмена восстановления ссылки" disabled={disabled}
            onClick={() => { setRetargeting(null); setTargetDraft(""); setError(null); }}>Отмена</button>
        </div>
      </form>}
      {storageWarning && <p role="status">Не удалось сохранить выбранную папку между запусками.</p>}
      <div className="project-library-tools">
        <form onSubmit={event => { event.preventDefault(); void createFolder(); }}>
          <input aria-label="Название новой папки" placeholder="Название папки" maxLength={100} value={folderName} onChange={event => setFolderName(event.target.value)} />
          <button type="submit" disabled={disabled || loading || !listing || !folderName.trim()}>Новая папка</button>
        </form>
        <form onSubmit={event => { event.preventDefault(); if (!disabled && !moving && !loading && listing && projectName.trim()) onCreateProject(location, projectName.trim()); }}>
          <input aria-label="Название проекта в папке" placeholder="Название проекта" maxLength={100} value={projectName} onChange={event => setProjectName(event.target.value)} />
          <button type="submit" disabled={disabled || !!moving || loading || !listing || !projectName.trim()}>Создать .vcut в папке</button>
        </form>
      </div>
      <button type="button" disabled={disabled || !!moving || loading || !listing}
        onClick={() => void addReference()} title="Добавить ссылку без копирования проекта или медиа">Добавить существующий проект</button>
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
            <button type="button" className="project-home-open-card" disabled={disabled || (!!moving && entry.kind !== "folder") || (entry.kind === "reference" && (entry.status !== "available" || !entry.targetPath))} aria-label={entry.kind === "folder" ? "Открыть папку " + entry.name : entry.kind === "reference" ? "Открыть ссылку " + entry.name : "Открыть файл " + entry.name}
              onClick={() => entry.kind === "folder" ? void selectLocation({ root: location.root, folders: [...location.folders, entry.name] }) : onOpenProject(entry.targetPath ?? entry.path)}>
              <ProjectThumbnail path={entry.kind === "project" ? entry.path : entry.kind === "reference" && entry.status === "available" ? entry.targetPath : undefined} generation={JSON.stringify([refresh, entry.modifiedMs, entry.sizeBytes])} fallback={entry.kind === "folder" ? "ПАПКА" : entry.kind === "reference" ? "ССЫЛКА" : "VCUT"} />
              <span className="project-home-card-details"><strong>{entry.name}</strong>
                {entry.kind === "reference" && <small title={entry.targetPath}>{entry.status === "missing" ? "Файл не найден: " : entry.status !== "available" ? "Файл недоступен: " : "Внешний проект: "}{entry.targetPath}</small>}
                <small>{entry.kind === "folder" ? "Папка" : fileSize(entry.sizeBytes)}
                  {entry.modifiedMs !== null ? " · " + new Date(entry.modifiedMs).toLocaleString("ru-RU") : ""}</small>
              </span>
            </button>
            {!moving && <div className="project-library-entry-actions">
              {entry.kind === "reference" ? <>
                {entry.status === "missing" && <button type="button" disabled={disabled || !!retargeting} aria-label={"Найти файл ссылки " + entry.name}
                  onClick={() => startRetarget(entry)}>Найти файл</button>}
                <button type="button" disabled={disabled || !!retargeting} aria-label={"Убрать ссылку " + entry.name}
                  title="Убрать только ссылку; исходный проект останется на диске" onClick={() => void removeReference(entry)}>Убрать ссылку</button>
              </>
                : renaming?.path === entry.path ? <form aria-label={"Переименование " + entry.name}
                onSubmit={event => { event.preventDefault(); void relocate(entry, location, location, renameName); }}>
                <input aria-label="Новое имя" value={renameName} onChange={event => setRenameName(event.target.value)} maxLength={100} autoFocus />
                <button type="submit" disabled={disabled || !renameName.trim()}>Сохранить имя</button>
                <button type="button" disabled={disabled} onClick={() => setRenaming(null)}>Отмена</button>
              </form> : <>
                <button type="button" disabled={disabled} aria-label={"Переименовать " + entry.name} onClick={() => startRename(entry)}>Переименовать</button>
                {entry.kind === "project" && <button type="button" disabled={disabled} aria-label={"Переместить " + entry.name}
                  onClick={() => { setRenaming(null); setRetargeting(null); setNotice(null); setError(null); setMoving({entry, from: location}); }}>Переместить</button>}
              </>}
            </div>}
          </li>)}
        </ul>}
      </>}
    </>}
  </section>;
}

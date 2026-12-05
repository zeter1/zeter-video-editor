import { useEffect, useState } from "react";
import { ProjectThumbnail } from "./ProjectThumbnail";
import { ProjectLibraryBrowser } from "./ProjectLibraryBrowser";
import { fileSize, projectLibrary, type FileInfo, type LibraryLocation, type RelocateRequest, type Relocation } from "./projectLibraryClient";
import packageInfo from "../../package.json";
import { selectRecentProjects, type RecentProject, type RecentSort } from "./recentProjects";

interface Props {
  records: readonly RecentProject[];
  busy: boolean;
  onCreate: (name: string) => void;
  onOpen: () => void;
  onOpenRecent: (path: string) => void;
  onFindMissing: (path: string, replacementPath?: string) => void;
  onRemove: (path: string) => void;
  storageWarning: boolean;
  nativeLibrary: boolean;
  onCreateInLibrary: (location: LibraryLocation, name: string) => void;
  activeProject: { name: string; unsaved: boolean } | null;
  onResume: () => void;
  onCloseActive: () => void;
  onRelocate: (request: RelocateRequest) => Promise<Relocation>;
  onSaveActive: () => void;
}

function duration(us: number): string {
  const seconds = Math.floor(us / 1_000_000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, "0")).join(":");
}

export function ProjectHome({ records, busy, onCreate, onOpen, onOpenRecent, onFindMissing, onRemove, storageWarning, nativeLibrary, onCreateInLibrary, activeProject, onResume, onSaveActive, onCloseActive, onRelocate }: Props) {
  const [name, setName] = useState("Новый проект");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<RecentSort>("recent");
  const [fileInfo, setFileInfo] = useState<Record<string, FileInfo>>({});
  const [refresh, setRefresh] = useState(0);
  const [recoveringPath, setRecoveringPath] = useState<string | null>(null);
  const [replacementPath, setReplacementPath] = useState("");
  const recoveryTarget = replacementPath.trim();
  // This is an explicit local Windows project path, not a search, URL or
  // directory traversal API. Rust still validates the project and its media.
  const validRecoveryTarget = /^[A-Za-z]:[\\/][^:\r\n]+\.vcut$/i.test(recoveryTarget);
  useEffect(() => {
    if (!nativeLibrary || records.length === 0) { setFileInfo({}); return; }
    let cancelled = false;
    setFileInfo({});
    void projectLibrary.inspect(records.map(item => item.path)).then(items => {
      if (!cancelled) setFileInfo(Object.fromEntries(items.map(item => [item.path, item])));
    }).catch(() => { /* metadata is optional; opening remains available */ });
    return () => { cancelled = true; };
  }, [records, refresh, nativeLibrary]);
  const visible = selectRecentProjects(records, query, sort);
  return (
    <section className="project-home" aria-label="Главная — проекты">
      <header className="project-home-header">
        <div className="brand-block"><span className="brand-mark" aria-hidden="true">Z</span>
          <strong>Zeter Видеоредактор</strong><span className="app-version">v{packageInfo.version}</span>
        </div>
        <span className="project-home-local">Локальные проекты</span>
      </header>
      <div className="project-home-content">
        <h1>Ваши проекты</h1>
        <p>Начните монтаж или продолжите работу с сохранённым проектом.</p>
        {activeProject && <section className="project-home-active" aria-label="Текущий проект">
          <div><strong>{activeProject.name}</strong>
            <p>{activeProject.unsaved ? "Есть несохранённые изменения. Проект остаётся открытым." : "Проект сохранён и остаётся открытым."}</p></div>
          <button type="button" disabled={busy} onClick={onResume}>Продолжить текущий проект</button>
          <button type="button" disabled={busy || !activeProject.unsaved} onClick={onSaveActive}>Сохранить текущий проект</button>
          <button type="button" disabled={busy} onClick={onCloseActive}>Закрыть проект</button>
        </section>}
        <div className="project-home-actions">
          <form onSubmit={event => { event.preventDefault(); if (!busy && name.trim()) onCreate(name.trim()); }}>
            <h2>Новый проект</h2>
            <label htmlFor="home-project-name">Название проекта</label>
            <input id="home-project-name" value={name} onChange={event => setName(event.target.value)} maxLength={100} disabled={busy} required />
            <button type="submit" className="project-home-primary" disabled={busy || !name.trim()}>Создать проект</button>
          </form>
          <section aria-label="Открыть сохранённый проект">
            <h2>Продолжить монтаж</h2>
            <p>Откройте существующий файл .vcut с вашего компьютера.</p>
            <button type="button" disabled={busy} onClick={onOpen}>Открыть проект</button>
          </section>
        </div>
        {nativeLibrary && <ProjectLibraryBrowser busy={busy} onOpenProject={onOpenRecent} onCreateProject={onCreateInLibrary} onRelocate={onRelocate} />}
        <div className="project-home-list-heading">
          <h2>Недавние проекты</h2>
          <div className="project-home-filters">
            <input aria-label="Поиск проектов" placeholder="Поиск по названию или пути" value={query} onChange={event => setQuery(event.target.value)} />
            <select aria-label="Сортировка проектов" value={sort} onChange={event => setSort(event.target.value as RecentSort)}>
              <option value="recent">Недавно открытые</option><option value="name">По названию</option>
            </select>
            {nativeLibrary && <button type="button" onClick={() => setRefresh(value => value + 1)}>Обновить</button>}
          </div>
        </div>
        {storageWarning && <p role="status">История проектов недоступна. Создание и открытие файлов работают независимо.</p>}
        {visible.length === 0 ? <p className="project-home-empty">{records.length ? "Проекты не найдены." : "Здесь появятся успешно открытые или сохранённые проекты."}</p> :
          <ul className="project-home-list">
            {visible.map(item => {
              const info = fileInfo[item.path];
              const missing = info?.status === "missing";
              return <li key={item.path} className={"project-home-card" + (missing ? " project-home-card-missing" : "")}>
              <button type="button" className="project-home-open-card" disabled={busy || missing} onClick={() => onOpenRecent(item.path)} aria-label={"Открыть " + item.name}>
                <ProjectThumbnail path={info?.status === "available" ? item.path : undefined} generation={JSON.stringify([refresh, item.openedAt, info?.modifiedMs, info?.sizeBytes])} fallback="VCUT" />
                <span className="project-home-card-details"><strong>{item.name}</strong>
                  <span title={item.path}>{item.path}</span>
                  <small>Последний доступ: {new Date(item.openedAt).toLocaleString("ru-RU")} · Длительность: {duration(item.durationUs)}</small>
                  {info?.status === "available" && <small>{fileSize(info.sizeBytes)}{info.modifiedMs !== null ? " · Изменён: " + new Date(info.modifiedMs).toLocaleString("ru-RU") : ""}</small>}
                  {missing && <small className="project-home-missing">Файл не найден</small>}
                  {info?.status === "unavailable" && <small>Сведения о файле недоступны</small>}
                </span>
              </button>
              {missing && <div className="project-library-entry-actions">
                <button type="button" disabled={busy} onClick={() => { setRecoveringPath(null); onFindMissing(item.path); }} aria-label={"Найти файл: " + item.name}>Найти файл</button>
                <button type="button" disabled={busy} aria-expanded={recoveringPath === item.path}
                  aria-label={"Указать путь: " + item.name}
                  onClick={() => { setRecoveringPath(item.path); setReplacementPath(""); }}>Указать путь</button>
              </div>}
              <button type="button" className="project-home-remove" disabled={busy} onClick={() => { if (recoveringPath === item.path) setRecoveringPath(null); onRemove(item.path); }}
                aria-label={"Убрать из недавних: " + item.name} title="Убрать только запись из списка; файлы остаются на диске">Убрать из списка</button>
              {missing && recoveringPath === item.path && <form className="project-library-recover project-home-recover"
                onSubmit={event => { event.preventDefault(); if (!busy && validRecoveryTarget) onFindMissing(item.path, recoveryTarget); }}>
                <p>Прежний путь: {item.path}</p>
                <label>Новый путь недавнего проекта
                  <input value={replacementPath} onChange={event => setReplacementPath(event.target.value)}
                    placeholder={"C:\\Проекты\\Монтаж.vcut"} disabled={busy} required
                    aria-invalid={!!recoveryTarget && !validRecoveryTarget} />
                </label>
                <p>Укажите полный путь к локальному файлу .vcut. Запись обновится только после успешного открытия проекта.</p>
                <div>
                  <button type="submit" disabled={busy || !validRecoveryTarget}>Восстановить проект</button>
                  <button type="button" disabled={busy} aria-label="Отмена восстановления проекта"
                    onClick={() => { setRecoveringPath(null); setReplacementPath(""); }}>Отмена</button>
                </div>
              </form>}
            </li>; })}
          </ul>}
      </div>
    </section>
  );
}

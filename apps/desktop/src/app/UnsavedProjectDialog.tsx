import { useEffect, useRef } from "react";

export type UnsavedChoice = "save" | "discard" | "cancel";

export function UnsavedProjectDialog({ name, onChoice }: { name: string; onChoice: (choice: UnsavedChoice) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  return <dialog ref={ref} className="unsaved-project-dialog" aria-labelledby="unsaved-project-title"
    onCancel={event => { event.preventDefault(); onChoice("cancel"); }}>
    <h2 id="unsaved-project-title">Несохранённые изменения</h2>
    <p>Сохранить изменения проекта «{name}» перед продолжением?</p>
    <div className="unsaved-project-actions">
      <button type="button" className="project-home-primary" onClick={() => onChoice("save")}>Сохранить</button>
      <button type="button" onClick={() => onChoice("discard")}>Не сохранять</button>
      <button type="button" autoFocus onClick={() => onChoice("cancel")}>Отмена</button>
    </div>
  </dialog>;
}

import { useEffect, useId, useState, type KeyboardEvent } from "react";

import { formatTimecode, parseTimecode } from "./timecode";

interface TimecodeInputProps {
  fps: number;
  timeUs: number;
  onSeek: (timeUs: number) => void;
  maxTimeUs: number;
  disabled?: boolean;
  accessibleName?: string;
}

/** Enter commits a frame-accurate seek; Escape or blur abandons draft edits. */
export function TimecodeInput({ fps, timeUs, onSeek, maxTimeUs, disabled = false, accessibleName = "Таймкод" }: TimecodeInputProps) {
  const inputId = useId();
  const [draft, setDraft] = useState(() => formatTimecode(timeUs, fps));
  const [editing, setEditing] = useState(false);
  const [invalid, setInvalid] = useState(false);

  // Derive the idle value directly. A passive effect that copies the live
  // clock into draft can run between focus/select and the first input event,
  // replacing the DOM value and collapsing its selection during playback.
  const value = editing && !disabled ? draft : formatTimecode(timeUs, fps);
  useEffect(() => {
    if (disabled) {
      setEditing(false);
      setInvalid(false);
    }
  }, [disabled]);

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (disabled || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setInvalid(false);
      setEditing(false);
      event.currentTarget.blur();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const parsed = parseTimecode(draft, fps);
      if (parsed === null || parsed > maxTimeUs) {
        setInvalid(true);
        return;
      }
      setDraft(formatTimecode(parsed, fps));
      setInvalid(false);
      setEditing(false);
      onSeek(parsed);
      event.currentTarget.blur();
    }
  }

  return (
    <div className="timeline-timecode-entry">
      <label htmlFor={inputId}>Таймкод</label>
      <input
        id={inputId}
        type="text"
        disabled={disabled}
        aria-label={accessibleName}
        aria-invalid={invalid}
        aria-describedby={invalid ? `${inputId}-error` : undefined}
        title="ЧЧ:ММ:СС:КК — без пропуска кадров. Enter: перейти, Esc: отменить"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onFocus={(event) => {
          setDraft(event.currentTarget.value);
          setEditing(true);
          setInvalid(false);
          event.currentTarget.select();
        }}
        onChange={(event) => {
          setEditing(true);
          setDraft(event.currentTarget.value);
          setInvalid(false);
        }}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          setEditing(false);
          setInvalid(false);
        }}
      />
      {invalid ? (
        <span id={`${inputId}-error`} className="timeline-timecode-error" role="alert">
          ЧЧ:ММ:СС:КК; номер кадра меньше {Math.round(fps)}, время в пределах шкалы
        </span>
      ) : null}
    </div>
  );
}

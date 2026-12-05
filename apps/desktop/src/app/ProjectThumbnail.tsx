import { useEffect, useRef, useState } from "react";
import { projectLibrary } from "./projectLibraryClient";

// Shared across both Home lists: one native decode at a time. Invisible or
// unmounted cards skip queued work, and never publish a superseded result.
let queue: Promise<void> = Promise.resolve();
const MAX_JPEG_BYTES = 256 * 1024;

function jpegUrl(bytes: number[]): string | null {
  if (bytes.length < 5 || bytes.length > MAX_JPEG_BYTES || bytes[0] !== 255 ||
      bytes[1] !== 216 || bytes[2] !== 255 ||
      bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217) return null;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.slice(offset, offset + 8192));
  }
  return "data:image/jpeg;base64," + btoa(binary);
}

export function ProjectThumbnail({ path, generation, fallback }: {
  path?: string; generation: string; fallback: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<{ key: string; src: string } | null>(null);
  const key = JSON.stringify([path, generation]);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let cancelled = false;
    setResult(null);
    if (!visible || !path) return;
    queue = queue.then(async () => {
      if (cancelled) return;
      try {
        const bytes = await projectLibrary.thumbnail(path);
        if (!cancelled && bytes) {
          const src = jpegUrl(bytes);
          if (src) setResult({ key, src });
        }
      } catch { /* optional preview; project actions remain available */ }
    });
    return () => { cancelled = true; };
  }, [path, key, visible]);
  return <span ref={ref} className="project-home-thumb" aria-hidden="true">
    {visible && path && result?.key === key
      ? <img data-testid="project-source-thumbnail" src={result.src} alt="" title="Кадр исходного клипа" onError={() => setResult(null)} />
      : fallback}
  </span>;
}

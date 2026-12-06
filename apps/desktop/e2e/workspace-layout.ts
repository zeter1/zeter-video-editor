import type { Page } from "@playwright/test";

// Measure real client coordinates, not the requested outer window size.
export async function inspectWorkspace(page: Page) {
  return page.evaluate(() => {
    const required = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error("Missing workspace element: " + selector);
      return element;
    };
    const shell = required(".app-shell");
    const viewport = { width: innerWidth, height: innerHeight };
    const root = document.documentElement;
    const problems: string[] = [];
    const inside = (r: DOMRect, bounds: { left: number; top: number; right: number; bottom: number }) =>
      r.left >= bounds.left - 1 && r.top >= bounds.top - 1 &&
      r.right <= bounds.right + 1 && r.bottom <= bounds.bottom + 1;
    const screen = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const boxes: Record<string, { width: number; height: number; overflowX: number; overflowY: number }> = {};
    for (const selector of [".app-shell", ".top-toolbar", ".brand-block", ".sequence-switcher",
      ".workspace-grid", ".left-panel", ".preview-panel", ".inspector-panel",
      ".timeline-panel", ".preview-stage", ".timeline-scroll"]) {
      const n = required(selector);
      const r = n.getBoundingClientRect();
      boxes[selector] = { width: r.width, height: r.height,
        overflowX: n.scrollWidth - n.clientWidth, overflowY: n.scrollHeight - n.clientHeight };
      if (!inside(r, screen) || r.width <= 0 || r.height <= 0) problems.push(selector + " outside client");
    }
    for (const n of [root, document.body, shell, required(".top-toolbar"), required(".brand-block"), required(".sequence-switcher")]) {
      if (n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1)
        problems.push((n.className || n.tagName) + " overflows: " + (n.scrollWidth-n.clientWidth) + "x" + (n.scrollHeight-n.clientHeight));
    }
    for (const n of document.querySelectorAll<HTMLElement>(
      ".top-toolbar button,.sequence-switcher button,.sequence-switcher select,.tool-grid button," +
      ".preview-controls button,.preview-controls input,.timeline-inline-toolbar button,.timeline-inline-toolbar input")) {
      if (!n.getClientRects().length || getComputedStyle(n).visibility === "hidden") {
        problems.push("Hidden command: " + n.textContent); continue;
      }
      const r = n.getBoundingClientRect();
      const name = n.getAttribute("aria-label") || n.textContent?.trim() || n.tagName;
      if (!inside(r, screen) || r.width <= 0 || r.height <= 0) problems.push(name + " outside viewport");
      for (let p = n.parentElement; p && p !== document.body; p = p.parentElement) {
        const s = getComputedStyle(p), b = p.getBoundingClientRect();
        const clips = (axis: string) => ["hidden", "clip", "auto", "scroll"].includes(axis);
        if ((clips(s.overflowX) && (r.left < b.left - 1 || r.right > b.right + 1)) ||
            (clips(s.overflowY) && (r.top < b.top - 1 || r.bottom > b.bottom + 1)))
          problems.push(name + " clipped by " + p.className);
      }
      if (!n.matches(":disabled")) {
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!hit || !n.contains(hit)) problems.push(name + " fails pointer hit-test");
      }
    }
    if (boxes[".preview-stage"].height < 100) problems.push("Preview stage too shallow");
    if (boxes[".timeline-scroll"].height < 120) problems.push("Timeline editing area too shallow");
    return { viewport, dpr: devicePixelRatio, boxes, problems };
  });
}

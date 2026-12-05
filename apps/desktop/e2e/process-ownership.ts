// Pure ownership rules, kept separate from the Windows process operations.
export interface ProcessIdentity {
  pid: number;
  createdAt: string; // UTC DateTime ticks; do not round through Number.
}

export interface ProcessEntry extends ProcessIdentity {
  parentPid: number;
}

export function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
  return a.pid === b.pid && a.createdAt === b.createdAt;
}

export function ownedProcessTree(entries: readonly ProcessEntry[], root: ProcessIdentity): ProcessEntry[] {
  const first = entries.find(entry => sameProcess(entry, root));
  if (!first) return [];
  const owned = [first];
  const seen = new Set([first.pid]);
  for (let i = 0; i < owned.length; i++) {
    for (const entry of entries) {
      // Windows can recycle a parent's PID while its old descendants live.
      // An actual child cannot predate the current instance of its parent.
      if (entry.parentPid === owned[i].pid && !seen.has(entry.pid)
          && BigInt(entry.createdAt) >= BigInt(owned[i].createdAt)) {
        owned.push(entry);
        seen.add(entry.pid);
      }
    }
  }
  return owned;
}

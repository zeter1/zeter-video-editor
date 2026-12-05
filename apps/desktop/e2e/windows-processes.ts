import { execFileSync } from "node:child_process";
import path from "node:path";
import { ownedProcessTree, sameProcess, type ProcessEntry, type ProcessIdentity } from "./process-ownership";

function powershell(script: string, input?: string): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + script],
    { input, encoding: "utf8", windowsHide: true, timeout: 10000 }).trim();
}

function snapshot(): ProcessEntry[] {
  return JSON.parse(powershell(`
    $rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -gt 0 -and $_.CreationDate } |
      ForEach-Object { @{pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; createdAt=$_.CreationDate.ToUniversalTime().Ticks.ToString()} });
    ConvertTo-Json -InputObject $rows -Compress`)) as ProcessEntry[];
}

export function captureProcessIdentity(pid: number, executable: string): ProcessIdentity {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid E2E root PID");
  const row = JSON.parse(powershell(`
    $p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}';
    if (!$p -or !$p.CreationDate -or !$p.ExecutablePath) { throw 'E2E root is missing' }
    [Console]::OutputEncoding=[Text.Encoding]::UTF8;
    ConvertTo-Json -InputObject @{pid=[int]$p.ProcessId; createdAt=$p.CreationDate.ToUniversalTime().Ticks.ToString(); executable=$p.ExecutablePath} -Compress`)) as ProcessIdentity & { executable: string };
  if (row.pid !== pid || path.win32.normalize(row.executable).toLowerCase() !== path.win32.normalize(executable).toLowerCase())
    throw new Error("E2E root executable identity mismatch");
  return { pid: row.pid, createdAt: row.createdAt };
}

export async function stopOwnedProcessTree(root: ProcessIdentity): Promise<number[]> {
  if (!Number.isSafeInteger(root.pid) || root.pid <= 0 || !/^\d{18}$/.test(root.createdAt))
    throw new Error("Missing or invalid E2E process identity; refusing termination");
  const owned = ownedProcessTree(snapshot(), root);
  if (!owned.length) return [];
  // Do not call taskkill /T: its traversal uses recycled numeric PIDs.
  // Open the process handle, verify its creation time, then kill that instance.
  // CIM timestamps have microsecond precision, while .NET exposes 100ns ticks.
  powershell(`
    # Windows PowerShell 5.1 emits the JSON array as one pipeline object.
    # Do not wrap it in @(...), which nests the array and breaks PID checks.
    $owned = [Console]::In.ReadToEnd() | ConvertFrom-Json;
    foreach ($item in $owned) {
      $p = Get-Process -Id $item.pid -ErrorAction SilentlyContinue;
      if (!$p) { continue }
      try {
        $null = $p.Handle;
        $delta = $p.StartTime.ToUniversalTime().Ticks - [long]$item.createdAt;
        if ($delta -lt 0 -or $delta -gt 9) { continue }
        if (!$p.HasExited) { $p.Kill() }
      } catch {
        $current = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $item.pid);
        if ($current -and $current.CreationDate.ToUniversalTime().Ticks.ToString() -eq $item.createdAt) { throw }
      } finally { $p.Dispose() }
    }
    # A missing process is expected after its parent exits. Do not propagate
    # the last suppressed Get-Process status as the script's exit code.
    exit 0`, JSON.stringify(owned));
  const deadline = Date.now() + 10_000;
  for (;;) {
    const current = snapshot();
    const alive = owned.filter(old => current.some(entry => sameProcess(old, entry)));
    if (!alive.length) return owned.map(entry => entry.pid);
    if (Date.now() >= deadline) throw new Error("Old Tauri process tree did not shut down; alive=" + alive.map(entry => entry.pid).join(","));
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

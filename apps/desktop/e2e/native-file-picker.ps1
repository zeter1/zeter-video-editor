param(
  [Parameter(Mandatory=$true)][int]$OwnerPid,
  [Parameter(Mandatory=$true)][string]$Title,
  [string]$SelectedPath,
  [switch]$Cancel
)
$ErrorActionPreference = 'Stop'
# Resolve the exact owned modal HWND first, without a desktop-wide UIA search.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ZeterPickerWindow {
  private delegate bool EnumProc(IntPtr hwnd, IntPtr param);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder s, int max);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] private static extern IntPtr GetParent(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
  [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr hwnd);
  public static void ClickOk(IntPtr dialog, int owner) {
    IntPtr button = GetDlgItem(dialog, 1);
    uint pid; GetWindowThreadProcessId(button, out pid);
    if (button == IntPtr.Zero || pid != (uint)owner || ClassName(button) != "Button" || !IsWindowVisible(button) || !IsWindowEnabled(button))
      throw new InvalidOperationException("Expected an enabled owned native OK button");
    if (!PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero))
      throw new InvalidOperationException("Native OK button BM_CLICK failed");
  }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder s, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wparam, string lparam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wparam, StringBuilder lparam, uint flags, uint timeout, out IntPtr result);
  private static string ClassName(IntPtr hwnd) {
    var name = new StringBuilder(256); GetClassName(hwnd, name, name.Capacity); return name.ToString();
  }
  public static void SetPath(IntPtr dialog, int owner, string path) {
    var edits = new System.Collections.Generic.List<IntPtr>();
    var controls = new StringBuilder();
    EnumChildWindows(dialog, delegate(IntPtr hwnd, IntPtr p) {
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      if (pid != (uint)owner || !IsWindowVisible(hwnd)) return true;
      string cls = ClassName(hwnd);
      controls.AppendFormat("{0}:{1} ", GetDlgCtrlID(hwnd), cls);
      if (cls != "Edit") return true;
      for (IntPtr parent = hwnd; parent != IntPtr.Zero && parent != dialog; parent = GetParent(parent)) {
        int id = GetDlgCtrlID(parent);
        if (id == 1148 || id == 1152) { edits.Add(hwnd); break; }
      }
      return true;
    }, IntPtr.Zero);
    if (edits.Count != 1) throw new InvalidOperationException("Expected one owned filename/folder Edit under control 1148 or 1152, found " + edits.Count + "; visible controls: " + controls);
    IntPtr result;
    if (SendMessageTimeout(edits[0], 0x000C, IntPtr.Zero, path, 2, 2000, out result) == IntPtr.Zero || result == IntPtr.Zero)
      throw new InvalidOperationException("Native filename WM_SETTEXT failed");
    var actual = new StringBuilder(path.Length + 2);
    if (SendMessageTimeout(edits[0], 0x000D, (IntPtr)actual.Capacity, actual, 2, 2000, out result) == IntPtr.Zero || actual.ToString() != path)
      throw new InvalidOperationException("Native filename readback mismatch");
  }
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wparam, IntPtr lparam);
  public static IntPtr Find(int owner, string title) {
    IntPtr result = IntPtr.Zero;
    EnumWindows(delegate(IntPtr hwnd, IntPtr p) {
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      if (pid != (uint)owner || !IsWindowVisible(hwnd)) return true;
      StringBuilder name = new StringBuilder(512);
      GetWindowText(hwnd, name, name.Capacity);
      if (name.ToString() != title) return true;
      result = hwnd; return false;
    }, IntPtr.Zero);
    return result;
  }
}
'@
$deadline = [DateTime]::UtcNow.AddSeconds(12)
$hwnd = [IntPtr]::Zero
while ([DateTime]::UtcNow -lt $deadline) {
  $hwnd = [ZeterPickerWindow]::Find($OwnerPid, $Title)
  if ($hwnd -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 100
}
if ($hwnd -eq [IntPtr]::Zero) { throw "No matching native dialog for owned pid ${OwnerPid}: $Title" }
Write-Output "Matched owned modal HWND $hwnd"
if ($Cancel) {
  if (![ZeterPickerWindow]::PostMessage($hwnd, 0x0111, [IntPtr]2, [IntPtr]::Zero)) { throw 'Cancel post failed' }
  Write-Output 'Native picker cancel posted'
  exit 0
}
if (!$SelectedPath) { throw 'A selected fixture path is required' }
# Explorer dialogs do not consistently expose UIA ValuePattern. Address the
# unique owned native Edit in the filename/folder host and read the text back.
[ZeterPickerWindow]::SetPath($hwnd, $OwnerPid, $SelectedPath)
Write-Output 'Native file/folder path set and verified'
[ZeterPickerWindow]::ClickOk($hwnd, $OwnerPid)
Write-Output 'Native picker OK button clicked'
$closedDeadline = [DateTime]::UtcNow.AddSeconds(4)
while ([DateTime]::UtcNow -lt $closedDeadline) {
  if ([ZeterPickerWindow]::Find($OwnerPid, $Title) -eq [IntPtr]::Zero) {
    Write-Output 'Owned native dialog closed'
    exit 0
  }
  Start-Sleep -Milliseconds 100
}
throw 'Owned native dialog did not close after clicking OK'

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
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$dialog = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
Write-Output 'Resolved native dialog UIA element'
function Find-Control([string]$Id) {
  $idCondition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $Id)
  $dialog.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCondition)
}
$input = Find-Control '1148'
if (!$input) { throw 'Native file name control 1148 not found' }
$pattern = $null
if (!$input.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
  $editCondition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Edit)
  $edit = $input.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editCondition)
  if (!$edit -or !$edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
    throw 'Native file name control does not expose a writable ValuePattern'
  }
}
$pattern.SetValue($SelectedPath)
Write-Output 'Native file name set'
$button = Find-Control '1'
if (!$button) { throw 'Native dialog Open action not found' }
$invoke = $null
if (!$button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
  throw 'Native dialog Open action does not expose InvokePattern'
}
$invoke.Invoke()
Write-Output 'Native picker Open invoked'

param([int]$OwnerPid,[string]$CreatedAt,[int]$Width,[int]$Height)
$ErrorActionPreference='Stop'
$p=Get-Process -Id $OwnerPid
$null=$p.Handle
$delta=$p.StartTime.ToUniversalTime().Ticks-[long]$CreatedAt
if($delta -lt 0 -or $delta -gt 9){throw 'PID identity mismatch'}
if($p.MainWindowHandle -eq 0){throw 'No main window'}
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ZeterResizeOwned {
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x,int y,int cx,int cy,uint flags);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int cmd);
}
'@
$h=$p.MainWindowHandle
[uint32]$actual=0
$null=[ZeterResizeOwned]::GetWindowThreadProcessId($h,[ref]$actual)
if($actual -ne $OwnerPid){throw 'HWND owner mismatch'}
$dpi=[ZeterResizeOwned]::GetDpiForWindow($h)
if($dpi -lt 96){throw 'Invalid DPI'}
$null=[ZeterResizeOwned]::ShowWindow($h,9)
if(![ZeterResizeOwned]::SetWindowPos($h,[IntPtr]::Zero,0,0,[int]($Width*$dpi/96),[int]($Height*$dpi/96),0x16)){throw 'Resize failed'}
$p.Dispose()
Write-Output "Resized owned HWND $h to ${Width}x${Height} logical outer dimensions (DPI $dpi)"

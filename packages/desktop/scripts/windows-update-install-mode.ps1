# Advance only the current-user page of the digest-verified published updater in the hosted VM.
param(
  [Parameter(Mandatory=$true)][string]$InstallerPath,
  [Parameter(Mandatory=$true)][string]$ExpectedSha256,
  [Parameter(Mandatory=$true)][string]$ExistingDirectory
)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY -ne 'cjhyy/codeshell' -or
    $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch') { throw 'Hosted acceptance job required' }
if ($ExpectedSha256 -notmatch '^[0-9a-f]{64}$') { throw 'Invalid asset digest' }
$name = [IO.Path]::GetFileNameWithoutExtension($InstallerPath)
if ($name -notmatch '^code-shell-Setup-\d+\.\d+\.\d+(?:-(?:rc|beta)\.\d+)?$') { throw 'Unexpected setup name' }
$pending = Join-Path $env:LOCALAPPDATA '@cjhyycode-shell-desktop-updater\pending'
if ([IO.Path]::GetFullPath($InstallerPath) -ine (Join-Path $pending ($name + '.exe'))) { throw 'Unexpected update cache' }
# A modal NSIS dialog can be owned by the setup window while the main window
# exposes no automation descendants. Enumerate only threads of this setup PID.
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class CodeShellSetupWindows {
  private delegate bool Visitor(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] private static extern bool EnumThreadWindows(int id, Visitor visit, IntPtr p);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr h, Visitor visit, IntPtr p);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr n, StringBuilder s, uint flags, uint timeout, out UIntPtr result);
  public static bool Owned(IntPtr h, int pid) {
    uint actual;
    return h != IntPtr.Zero && GetWindowThreadProcessId(h, out actual) != 0 && actual == (uint)pid;
  }
  public static IntPtr[] Dialogs(Process setup) {
    var result = new List<IntPtr>();
    foreach (ProcessThread thread in setup.Threads) {
      EnumThreadWindows(thread.Id, delegate(IntPtr h, IntPtr p) {
        if (Owned(h,setup.Id) && IsWindowVisible(h)) result.Add(h);
        return result.Count < 16;
      }, IntPtr.Zero);
      if (result.Count >= 16) break;
    }
    return result.ToArray();
  }
  public static IntPtr[] Children(IntPtr dialog, int pid) {
    var result = new List<IntPtr>();
    if (Owned(dialog,pid)) EnumChildWindows(dialog, delegate(IntPtr h, IntPtr p) {
      if (Owned(h,pid) && IsWindowVisible(h)) result.Add(h);
      return result.Count < 96;
    }, IntPtr.Zero);
    return result.ToArray();
  }
  [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] private static extern int GetWindowStyle(IntPtr h, int index);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")] private static extern IntPtr ButtonMessage(IntPtr h, uint message, UIntPtr w, IntPtr l, uint flags, uint timeout, out UIntPtr result);
  public sealed class Control {
    public IntPtr Handle;
    public string Class, Text;
    public int Id, ButtonType;
    public bool Enabled;
  }
  public static Control Read(IntPtr h, int pid) {
    if (!Owned(h,pid) || !IsWindowVisible(h)) return null;
    var cls = new StringBuilder(64);
    GetClassName(h,cls,cls.Capacity);
    string name = cls.ToString(), text = "";
    if (name == "#32770" || name == "Static" || name == "Button" || name == "Edit") {
      var caption = new StringBuilder(512); UIntPtr length;
      // WM_GETTEXT is marshalled by Windows for built-in controls.
      if (SendMessageTimeout(h,13,(UIntPtr)(uint)caption.Capacity,caption,2,150,out length) != IntPtr.Zero)
        text = caption.ToString();
    }
    return new Control { Handle=h, Class=name, Text=text, Id=GetDlgCtrlID(h),
      ButtonType=GetWindowStyle(h,-16) & 15, Enabled=IsWindowEnabled(h) };
  }
  public static bool Selected(IntPtr radio, int pid) {
    var c = Read(radio,pid); UIntPtr result;
    return c != null && c.Class == "Button" && (c.ButtonType == 4 || c.ButtonType == 9) &&
      ButtonMessage(radio,240,UIntPtr.Zero,IntPtr.Zero,2,250,out result) != IntPtr.Zero && result.ToUInt64()==1;
  }
  public static void Activate(IntPtr button, int pid, string expectedText, bool radio) {
    var c=Read(button,pid);
    if (c==null || !c.Enabled || c.Class!="Button" || c.Text!=expectedText ||
      (radio ? (c.ButtonType!=4 && c.ButtonType!=9) : (c.Id!=1 || (c.ButtonType!=0 && c.ButtonType!=1))))
      throw new InvalidOperationException("Verified setup button changed");
    UIntPtr result;
    // BM_CLICK on the revalidated control, without activating the desktop.
    if (ButtonMessage(button,245,UIntPtr.Zero,IntPtr.Zero,2,2000,out result) == IntPtr.Zero)
      throw new InvalidOperationException("Setup did not acknowledge the button");
  }
}
'@
$expectedAccount = [Environment]::UserName
$clock = [Diagnostics.Stopwatch]::StartNew()
$state = 'setup-not-observed'
$verifiedGeneration = ''
$pages = [Collections.Generic.List[object]]::new()
$confirmed = [Collections.Generic.HashSet[string]]::new()
$seen = [Collections.Generic.HashSet[string]]::new()
function Safe-SetupCaption([string]$value) {
  $value = $value.Replace('&','').Replace([Environment]::UserName, '[runner]').Trim()
  $value = ($value -replace '[A-Za-z]:\\[^\r\n]*','[path]' -replace '[\x00-\x1f\x7f]',' ')
  return $value.Substring(0, [Math]::Min(100, $value.Length))
}

while ($clock.Elapsed.TotalSeconds -lt 65) {
  Start-Sleep -Milliseconds 500
  $candidates = @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $InstallerPath })
  if ($candidates.Count -ne 1) { continue }
  $setup = $candidates[0]
  $generation = [string]$setup.Id + '/' + $setup.StartTime.ToFileTimeUtc()
  if ($verifiedGeneration -ne $generation) {
    if ((Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash -ine $ExpectedSha256) { throw 'Cached setup digest mismatch' }
    $verifiedGeneration = $generation
  }
  $state = 'setup-observed'
  $native = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $setup.Id)
  if ($native.ExecutablePath -ine $InstallerPath -or $native.CommandLine -notmatch '(?:^|\s)--updated(?:\s|$)') { continue }
  foreach ($handle in [CodeShellSetupWindows]::Dialogs($setup)) {
    $dialog = [CodeShellSetupWindows]::Read($handle,$setup.Id)
    if (!$dialog -or $dialog.Class -ne '#32770') { continue }
    $state = 'other-setup-page'
    $heading = $false; $directoryHeading = $false; $directoryMatches = $false
    $allUsers = $false; $radio = $null; $advance = $null
    $labels = [Collections.Generic.List[string]]::new()
    $children = [CodeShellSetupWindows]::Children($handle,$setup.Id)
    foreach ($childHandle in $children) {
      $item = [CodeShellSetupWindows]::Read($childHandle,$setup.Id)
      if (!$item) { continue }
      $caption = $item.Text.Replace('&','').Trim()
      if ($labels.Count -lt 24 -and $item.Class -in @('Static','Button')) {
        $labels.Add(("{0} {1} {2}" -f $item.Class, $item.Id, (Safe-SetupCaption $caption)))
      }
      if ($item.Class -eq 'Static' -and $caption -ceq 'Choose Installation Options') { $heading = $true }
      if ($item.Class -eq 'Static' -and $caption -ceq 'Choose Install Location') { $directoryHeading = $true }
      if ($item.Class -eq 'Edit' -and $item.Text -ieq $ExistingDirectory) { $directoryMatches = $true }
      if ($item.Class -eq 'Button' -and $item.ButtonType -in @(4,9)) {
        if ($caption.StartsWith('Anyone who uses this computer')) { $allUsers = $true }
        if ($item.Enabled -and $caption -ieq ("Only for me (" + $expectedAccount + ")")) { $radio = $item }
      }
      if ($item.Class -eq 'Button' -and $item.Id -eq 1 -and $item.ButtonType -in @(0,1) -and
          $item.Enabled -and $caption -in @('Next >','Next','Install')) { $advance = $item }
    }
    $title = Safe-SetupCaption $dialog.Text
    $signature = $title + '|' + $children.Count + '|' + ($labels -join '|')
    if ($pages.Count -lt 8 -and $seen.Add($signature)) {
      $pages.Add([ordered]@{ title=$title; nativeChildren=$children.Count; labels=$labels.ToArray() })
    }
    if (!$advance -or $setup.HasExited) { continue }
    if (($heading -or $allUsers) -and $radio) {
      if (!$confirmed.Add('current-user')) { continue }
      if (![CodeShellSetupWindows]::Selected($radio.Handle,$setup.Id)) {
        [CodeShellSetupWindows]::Activate($radio.Handle,$setup.Id,$radio.Text,$true)
      }
      if (![CodeShellSetupWindows]::Selected($radio.Handle,$setup.Id)) { throw 'Current-user scope not selected' }
    } elseif ($directoryHeading -and $directoryMatches) {
      if (!$confirmed.Add('existing-directory')) { continue }
    } else { continue }
    [CodeShellSetupWindows]::Activate($advance.Handle,$setup.Id,$advance.Text,$false)
  }
}
[Console]::Out.WriteLine(([ordered]@{ state=$state; confirmed=@($confirmed); pages=$pages.ToArray() } | ConvertTo-Json -Compress -Depth 5))

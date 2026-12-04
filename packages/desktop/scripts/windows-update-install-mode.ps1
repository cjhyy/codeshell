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
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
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
  public static string Label(IntPtr h, int pid) {
    if (!Owned(h,pid)) return "";
    var cls = new StringBuilder(64);
    GetClassName(h,cls,cls.Capacity);
    if (!String.Equals(cls.ToString(),"Static",StringComparison.OrdinalIgnoreCase) &&
        !String.Equals(cls.ToString(),"Button",StringComparison.OrdinalIgnoreCase)) return "";
    var label = new StringBuilder(256);
    UIntPtr length;
    // WM_GETTEXT, abort if hung. Only read standard visible setup labels.
    SendMessageTimeout(h,13,(UIntPtr)(uint)label.Capacity,label,2,100,out length);
    return label.ToString();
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
   try {
    if (![CodeShellSetupWindows]::Owned($handle,$setup.Id)) { continue }
    $root = [Windows.Automation.AutomationElement]::FromHandle($handle)
    if ($root.Current.ProcessId -ne $setup.Id) { continue }
    $state = 'other-setup-page'
    $controls = @($root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition))
    $children = [CodeShellSetupWindows]::Children($handle,$setup.Id)
    foreach ($childHandle in $children) {
      $controls += [Windows.Automation.AutomationElement]::FromHandle($childHandle)
    }
    $heading = $false; $directoryHeading = $false; $directoryMatches = $false
    $allUsers = $false; $radio = $null; $advance = $null
    $labels = [Collections.Generic.List[string]]::new()
    foreach ($control in $controls) {
      $item = $control.Current
      if ($item.ProcessId -ne $setup.Id) { continue }
      $caption = ([string]$item.Name).Replace('&','').Trim()
      if (!$caption -and $item.NativeWindowHandle) {
        $caption = [CodeShellSetupWindows]::Label([IntPtr]$item.NativeWindowHandle,$setup.Id).Replace('&','').Trim()
      }
      $kind = $item.ControlType.ProgrammaticName
      if ($labels.Count -lt 24 -and $caption -and $kind -in @('ControlType.Button','ControlType.RadioButton','ControlType.Text')) {
        $line = "{0} {1} {2} visible={3}" -f $kind, $item.AutomationId, (Safe-SetupCaption $caption), (!$item.IsOffscreen)
        if (!$labels.Contains($line)) { $labels.Add($line) }
      }
      if ($item.IsOffscreen) { continue }
      if ($caption -ceq 'Choose Installation Options') { $heading = $true }
      if ($caption -ceq 'Choose Install Location') { $directoryHeading = $true }
      if ($item.ControlType -eq [Windows.Automation.ControlType]::RadioButton -and $caption.StartsWith('Anyone who uses this computer')) { $allUsers = $true }
      if ($item.ControlType -eq [Windows.Automation.ControlType]::Edit) {
        $value = $null
        if ($control.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
          if ($value.Current.Value -ieq $ExistingDirectory) { $directoryMatches = $true }
        }
      }
      if ($item.ControlType -eq [Windows.Automation.ControlType]::RadioButton -and
          $caption -ieq ("Only for me (" + $expectedAccount + ")") -and $item.IsEnabled) { $radio = $control }
      if ($item.ControlType -eq [Windows.Automation.ControlType]::Button -and $item.AutomationId -eq '1' -and
          $caption -in @('Next >','Next','Install') -and $item.IsEnabled) { $advance = $control }
    }
    $title = Safe-SetupCaption $root.Current.Name
    $signature = $title + '|' + $children.Count + '|' + ($labels -join '|')
    if ($pages.Count -lt 8 -and $seen.Add($signature)) {
      $pages.Add([ordered]@{ title=$title; nativeChildren=$children.Count; labels=$labels.ToArray() })
    }
    if (!$advance) { continue }
    if (($heading -or $allUsers) -and $radio) {
      if (!$confirmed.Add('current-user')) { continue }
      $selection = $radio.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
      if (!$selection.Current.IsSelected) { $selection.Select() }
      if (!$selection.Current.IsSelected) { throw 'Current-user scope not selected' }
    } elseif ($directoryHeading -and $directoryMatches) {
      if (!$confirmed.Add('existing-directory')) { continue }
    } else { continue }
    if ($setup.HasExited -or ![CodeShellSetupWindows]::Owned($handle,$setup.Id) -or $root.Current.ProcessId -ne $setup.Id) { throw 'Setup changed before confirmation' }
    $advance.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  } catch [Windows.Automation.ElementNotAvailableException] {
    # A successful page transition destroys its previous native controls.
    continue
   }
  }
}
[Console]::Out.WriteLine(([ordered]@{ state=$state; confirmed=@($confirmed); pages=$pages.ToArray() } | ConvertTo-Json -Compress -Depth 5))

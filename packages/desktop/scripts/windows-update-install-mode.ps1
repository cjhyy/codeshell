# Advance only the current-user page of the digest-verified published updater in the hosted VM.
param(
  [Parameter(Mandatory=$true)][string]$InstallerPath,
  [Parameter(Mandatory=$true)][string]$ExpectedSha256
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
$expectedAccount = [Environment]::UserName
$clock = [Diagnostics.Stopwatch]::StartNew()
$state = 'setup-not-observed'
$verified = $false
while ($clock.Elapsed.TotalSeconds -lt 65) {
  Start-Sleep -Milliseconds 500
  $candidates = @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $InstallerPath })
  if ($candidates.Count -ne 1) { continue }
  $setup = $candidates[0]
  if (!$verified) {
    if ((Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash -ine $ExpectedSha256) { throw 'Cached setup digest mismatch' }
    $verified = $true
  }
  $state = 'setup-observed'
  if ($setup.MainWindowHandle -eq [IntPtr]::Zero) { continue }
  $native = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $setup.Id)
  if ($native.ExecutablePath -ine $InstallerPath -or $native.CommandLine -notmatch '(?:^|\s)--updated(?:\s|$)') { continue }
  $root = [Windows.Automation.AutomationElement]::FromHandle($setup.MainWindowHandle)
  if ($root.Current.ProcessId -ne $setup.Id) { continue }
  $state = 'other-setup-page'
  $controls = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
  $heading = $false; $radio = $null; $advance = $null
  foreach ($control in $controls) {
    $item = $control.Current
    if ($item.ProcessId -ne $setup.Id -or $item.IsOffscreen) { continue }
    $caption = $item.Name.Replace('&','').Trim()
    if ($caption -ceq 'Choose Installation Options') { $heading = $true }
    if ($item.ControlType -eq [Windows.Automation.ControlType]::RadioButton -and
        $caption -ieq ("Only for me (" + $expectedAccount + ")") -and $item.IsEnabled) { $radio = $control }
    if ($item.ControlType -eq [Windows.Automation.ControlType]::Button -and $item.AutomationId -eq '1' -and
        $caption -in @('Next >','Next','Install') -and $item.IsEnabled) { $advance = $control }
  }
  if (!$heading -or !$radio -or !$advance) { continue }
  $selection = $radio.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
  if (!$selection.Current.IsSelected) { $selection.Select() }
  if (!$selection.Current.IsSelected) { throw 'Current-user scope not selected' }
  if ($setup.HasExited -or $root.Current.ProcessId -ne $setup.Id) { throw 'Setup changed before confirmation' }
  $advance.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  $state = 'confirmed-current-user'
  break
}
[Console]::Out.WriteLine($state)

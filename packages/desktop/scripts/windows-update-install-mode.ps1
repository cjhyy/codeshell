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
$expectedAccount = [Environment]::UserName
$clock = [Diagnostics.Stopwatch]::StartNew()
$state = 'setup-not-observed'
$verified = $false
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
  if (!$verified) {
    if ((Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash -ine $ExpectedSha256) { throw 'Cached setup digest mismatch' }
    $verified = $true
  }
  $state = 'setup-observed'
  if ($setup.MainWindowHandle -eq [IntPtr]::Zero) { continue }
  $native = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $setup.Id)
  if ($native.ExecutablePath -ine $InstallerPath -or $native.CommandLine -notmatch '(?:^|\s)--updated(?:\s|$)') { continue }
  try {
    $root = [Windows.Automation.AutomationElement]::FromHandle($setup.MainWindowHandle)
    if ($root.Current.ProcessId -ne $setup.Id) { continue }
    $state = 'other-setup-page'
    $controls = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
    $heading = $false; $directoryHeading = $false; $directoryMatches = $false
    $allUsers = $false; $radio = $null; $advance = $null
    $labels = [Collections.Generic.List[string]]::new()
    foreach ($control in $controls) {
      $item = $control.Current
      if ($item.ProcessId -ne $setup.Id) { continue }
      $caption = ([string]$item.Name).Replace('&','').Trim()
      $kind = $item.ControlType.ProgrammaticName
      if ($labels.Count -lt 24 -and $caption -and $kind -in @('ControlType.Button','ControlType.RadioButton','ControlType.Text')) {
        $labels.Add(("{0} {1} {2} visible={3}" -f $kind, $item.AutomationId, (Safe-SetupCaption $caption), (!$item.IsOffscreen)))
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
    $signature = $title + '|' + ($labels -join '|')
    if ($pages.Count -lt 8 -and $seen.Add($signature)) {
      $pages.Add([ordered]@{ title=$title; labels=$labels.ToArray() })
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
    if ($setup.HasExited -or $root.Current.ProcessId -ne $setup.Id) { throw 'Setup changed before confirmation' }
    $advance.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  } catch [Windows.Automation.ElementNotAvailableException] {
    # A successful page transition destroys its previous native controls.
    continue
  }
}
[Console]::Out.WriteLine(([ordered]@{ state=$state; confirmed=@($confirmed); pages=$pages.ToArray() } | ConvertTo-Json -Compress -Depth 5))

# Nara - one-step setup (Windows).
# Run from the repo (.\setup.ps1) or directly via:
#   irm https://raw.githubusercontent.com/antare74/nara/main/setup.ps1 | iex
$ErrorActionPreference = "Stop"

$DIR = if ($PSScriptRoot) { $PSScriptRoot } else { $null }
$REPO = "antare74/nara"
$EXT_ID = "bnphldjahaddbdkgffnondpbjfidonha"   # fixed extension ID from manifest.json "key"
$HOST_NAME = "com.agypanel.host"

# 1. Use local Rust binary if available (or build if cargo is installed)
if ($DIR -and (Test-Path (Join-Path $DIR "native-host\Cargo.toml"))) {
  $rustBin = Join-Path $DIR "native-host\target\release\nara-host.exe"
  $cargo = Get-Command cargo -ErrorAction SilentlyContinue
  if (-not (Test-Path $rustBin) -and $cargo) {
    Write-Host "  -> building nara-host (Rust)..."
    & $cargo.Source build --release --manifest-path (Join-Path $DIR "native-host\Cargo.toml")
  }
  if (Test-Path $rustBin) {
    & $rustBin setup
    exit $LASTEXITCODE
  }
}

# 2. Download official release binary (zero Python / Rust required)
$tmpExe = Join-Path $env:TEMP ("nara-host-" + $PID + ".exe")
$dlUrl = "https://github.com/$REPO/releases/latest/download/nara-host-windows-x64.exe"
try {
  Write-Host "  -> downloading nara-host-windows-x64.exe..."
  Invoke-WebRequest -Uri $dlUrl -OutFile $tmpExe -UseBasicParsing
  if ((Test-Path $tmpExe) -and ((Get-Item $tmpExe).Length -gt 0)) {
    & $tmpExe setup
    $rc = $LASTEXITCODE
    Remove-Item $tmpExe -Force -ErrorAction SilentlyContinue
    if ($rc -eq 0 -and -not $DIR) {
      $extDir = Join-Path $env:USERPROFILE "nara-extension"
      if (-not (Test-Path (Join-Path $extDir "manifest.json"))) {
        $zipTmp = Join-Path $env:TEMP ("nara-ext-" + $PID + ".zip")
        $extUrl = "https://github.com/$REPO/releases/latest/download/nara-extension.zip"
        try {
          Write-Host "  -> downloading Chrome extension into $extDir..."
          Invoke-WebRequest -Uri $extUrl -OutFile $zipTmp -UseBasicParsing
          Expand-Archive -Path $zipTmp -DestinationPath $extDir -Force
          Write-Host "  [ok] extension ready at: $extDir"
        } catch {}
        Remove-Item $zipTmp -Force -ErrorAction SilentlyContinue
      }
      Write-Host ""
      Write-Host "To finish loading Nara in Chrome:"
      Write-Host "  1. Open chrome://extensions"
      Write-Host "  2. Enable Developer mode (top-right) -> Load unpacked -> select: $extDir"
      Write-Host "  3. Click the puzzle icon in Chrome toolbar -> Pin Nara -> click Nara icon"
    }
    exit $rc
  }
} catch {
  Remove-Item $tmpExe -Force -ErrorAction SilentlyContinue
}

# 3. Fallback to local Python host when running inside a cloned repo
if (-not $DIR -or -not (Test-Path (Join-Path $DIR "host\agy_host.py"))) {
  Write-Host "Failed to download release binary ($REPO) and local repo files were not found." -ForegroundColor Red
  Write-Host "Clone the repo first: git clone https://github.com/$REPO.git ; cd nara ; .\setup.ps1"
  exit 1
}

function Refresh-Path {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $extra = @(
    (Join-Path $env:USERPROFILE ".local\bin"),
    (Join-Path $env:USERPROFILE ".gemini\antigravity-cli\bin"),
    (Join-Path $env:LOCALAPPDATA "Programs\antigravity-cli"),
    (Join-Path $env:LOCALAPPDATA "antigravity-cli\bin"),
    (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links")
  )
  $parts = @()
  foreach ($chunk in @($extra + @($user, $machine, $env:Path))) {
    if ($chunk) {
      foreach ($p in ($chunk -split ";")) {
        $t = $p.Trim()
        if ($t -and -not ($parts -contains $t)) { $parts += $t }
      }
    }
  }
  $env:Path = ($parts -join ";")
}

function Resolve-Python {
  $probes = @(
    @("py", "-3"),
    @("python"),
    @("python3")
  )
  $pyGlobs = @(
    (Join-Path $env:LOCALAPPDATA "Programs\Python\Python3*\python.exe"),
    (Join-Path $env:ProgramFiles "Python3*\python.exe")
  )
  foreach ($g in $pyGlobs) {
    foreach ($f in (Get-Item $g -ErrorAction SilentlyContinue)) {
      $probes += ,@($f.FullName)
    }
  }
  foreach ($p in $probes) {
    $exe = $p[0]
    $args = @()
    if ($p.Length -gt 1) { $args += $p[1..($p.Length - 1)] }
    $cmd = Get-Command $exe -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    try {
      $out = & $cmd.Source @args -c "import sys; print(sys.executable)" 2>$null
      if ($LASTEXITCODE -eq 0 -and $out) {
        $resolved = ($out | Select-Object -First 1).Trim()
        if ($resolved -and (Test-Path $resolved) -and ($resolved -notmatch "\\WindowsApps\\")) {
          return $resolved
        }
      }
    } catch {}
  }
  return $null
}

Refresh-Path

$pyExe = Resolve-Python
if (-not $pyExe) {
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    Write-Host "  -> Python 3 not found, installing via winget..."
    & $winget.Source install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements --silent | Out-Null
    Refresh-Path
    $pyExe = Resolve-Python
  }
}
if (-not $pyExe) {
  Write-Host "Python 3 is not installed." -ForegroundColor Red
  Write-Host "Install it from https://www.python.org/downloads/ (check 'Add python.exe to PATH'), then re-run setup.ps1"
  exit 1
}
Write-Host "  [ok] Python: $pyExe"

$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if (-not $agyCmd) {
  Write-Host "  -> Antigravity CLI (agy) is not installed, installing..."
  irm https://antigravity.google/cli/install.ps1 | iex
  Refresh-Path
  $agyCmd = Get-Command agy -ErrorAction SilentlyContinue
}
if (-not $agyCmd) {
  Write-Host "Failed to install Antigravity CLI (agy) automatically." -ForegroundColor Red
  Write-Host "Run manually in PowerShell:"
  Write-Host "  irm https://antigravity.google/cli/install.ps1 | iex"
  exit 1
}
$agyExe = $agyCmd.Source
Write-Host "  [ok] agy: $agyExe"

$stateDir = Join-Path $env:LOCALAPPDATA "agy-panel"
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

$hostScript = Join-Path $DIR "host\agy_host.py"
$batPath = Join-Path $stateDir "agy_host.bat"
$batContent = "@echo off`r`n`"$pyExe`" -I `"$hostScript`" %*`r`n"
[System.IO.File]::WriteAllText($batPath, $batContent, [System.Text.Encoding]::ASCII)

$manifestObj = [ordered]@{
  name            = $HOST_NAME
  description     = "agy Panel host"
  path            = $batPath
  type            = "stdio"
  allowed_origins = @("chrome-extension://$EXT_ID/")
}
$manifestJson = ($manifestObj | ConvertTo-Json -Depth 4) + "`r`n"
$manifestPath = Join-Path $stateDir "$HOST_NAME.json"
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, (New-Object System.Text.UTF8Encoding $false))

$browsers = @(
  @{ Name = "Google Chrome";      Reg = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HOST_NAME";               Dir = (Join-Path $env:LOCALAPPDATA "Google\Chrome\User Data") },
  @{ Name = "Google Chrome Beta"; Reg = "HKCU:\Software\Google\Chrome Beta\NativeMessagingHosts\$HOST_NAME";          Dir = (Join-Path $env:LOCALAPPDATA "Google\Chrome Beta\User Data") },
  @{ Name = "Chromium";           Reg = "HKCU:\Software\Chromium\NativeMessagingHosts\$HOST_NAME";                    Dir = (Join-Path $env:LOCALAPPDATA "Chromium\User Data") },
  @{ Name = "Brave";              Reg = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HOST_NAME"; Dir = (Join-Path $env:LOCALAPPDATA "BraveSoftware\Brave-Browser\User Data") },
  @{ Name = "Microsoft Edge";     Reg = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HOST_NAME";              Dir = (Join-Path $env:LOCALAPPDATA "Microsoft\Edge\User Data") },
  @{ Name = "Vivaldi";            Reg = "HKCU:\Software\Vivaldi\NativeMessagingHosts\$HOST_NAME";                     Dir = (Join-Path $env:LOCALAPPDATA "Vivaldi\User Data") }
)

$n = 0
foreach ($b in $browsers) {
  if (Test-Path $b.Dir) {
    New-Item -Path $b.Reg -Force | Out-Null
    Set-ItemProperty -Path $b.Reg -Name "(default)" -Value $manifestPath
    Write-Host "  [ok] native host -> $($b.Name)"
    $n++
  }
}
if ($n -eq 0) {
  $chromeReg = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HOST_NAME"
  New-Item -Path $chromeReg -Force | Out-Null
  Set-ItemProperty -Path $chromeReg -Name "(default)" -Value $manifestPath
  Write-Host "  [ok] native host -> Google Chrome (default)"
}

$mcpScript = Join-Path $DIR "host\browser_mcp.py"
& $agyExe mcp add browser $pyExe -I $mcpScript | Out-Null
& $agyExe mcp enable browser | Out-Null
Write-Host "  [ok] agy CLI can now control Chrome via the browser MCP server"

$mcpList = & $agyExe mcp list 2>$null
if ($mcpList -and ($mcpList | Select-String -Pattern "^chrome\s+.*enabled.*playwright")) {
  & $agyExe mcp disable chrome | Out-Null
  Write-Host "  [ok] disabled legacy Playwright MCP (browser tools are now provided by Nara)"
}

$loggedIn = $false
try {
  & $agyExe login --status 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { $loggedIn = $true }
} catch {}

if ($loggedIn) {
  Write-Host "  [ok] agy is signed in"
} else {
  Write-Host "  -> opening Antigravity (agy) sign-in..."
  & $agyExe login
}

Write-Host ""
Write-Host "Setup complete!"
Write-Host "If the extension isn't loaded yet: chrome://extensions -> Developer mode -> Load unpacked -> $DIR"
Write-Host "The Nara panel in Chrome will connect automatically within a few seconds."

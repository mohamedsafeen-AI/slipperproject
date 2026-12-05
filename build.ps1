# ============================================================================
#  BASIC FOOTGEAR — build.ps1  (dynamic JDK detection, no hardcoded trust)
#  NEVER trusts a pre-set JAVA_HOME (that's the classic "invalid directory"
#  failure — user-set paths, quotes, trailing backslashes, missing \jbr).
#  Every candidate is validated by ACTUALLY RUNNING java.exe -version.
# ============================================================================
$ErrorActionPreference = 'SilentlyContinue'

# ---------------------------------------------------------------
# 1) Build candidate list: existing JAVA_HOME first (validated anyway),
#    then every standard Android Studio location.
# ---------------------------------------------------------------
$targets = @()
$existing = [Environment]::GetEnvironmentVariable('JAVA_HOME', 'Process')
if ($existing) { $targets += $existing.Trim(' ', '"') }
$targets += @(
  'C:\Program Files\Android\Android Studio1\jbr',
  'C:\Program Files\Android\Android Studio2\jbr',
  'C:\Program Files\Android\Android Studio Preview\jbr',
  'C:\Program Files\Android\Android Studio\jbr',
  'C:\Program Files\Android\Android Studio\jre',
  "$env:LOCALAPPDATA\Programs\Android Studio\jbr",
  'D:\Android\Android Studio\jbr',
  'C:\Program Files\Java\jdk-25',
  'C:\Program Files\Java\jdk-21',
  'C:\Program Files\Eclipse Adoptium\jdk-21'
)

# ---------------------------------------------------------------
# 2) Validate: bin\java.exe must exist AND actually execute.
#    NOTE: java -version writes to stderr; with PowerShell
#    $ErrorActionPreference='SilentlyContinue' those ErrorRecords get
#    swallowed BEFORE they reach a variable — so we probe through
#    cmd.exe with a file redirect instead (immune to that mode).
# ---------------------------------------------------------------
$valid = $null
foreach ($t in $targets) {
  if (-not $t) { continue }
  $exe = Join-Path $t 'bin\java.exe'
  if (-not (Test-Path -LiteralPath $exe)) {
    Write-Output "absent java.exe: $t"
    continue
  }
  $tmp = Join-Path $env:TEMP ("jv_" + [guid]::NewGuid().ToString('N') + '.txt')
  & cmd.exe /c "`"$exe`" -version > `"$tmp`" 2>&1"
  $code = $LASTEXITCODE
  $ver = ''
  if (Test-Path $tmp) {
    $ver = ((Get-Content -LiteralPath $tmp -Raw) -split "`r?`n")[0].Trim()
    Remove-Item -LiteralPath $tmp -Force
  }
  if ($code -ne 0 -or $ver -notmatch 'openjdk|java version') {
    Write-Output ("not runnable (exit " + $code + "): " + $t)
    continue
  }
  $ver = ($ver -replace '.*?(openjdk.*)', '$1')
  Write-Output ("DETECTED VALID JDK: " + $t)
  Write-Output ("  " + $ver)
  $valid = $t
  break
}
if (-not $valid) {
  Write-Output 'FATAL: no valid JDK (jbr) found on this machine'
  exit 1
}

# ---------------------------------------------------------------
# 3) Set session env — spaces fine, quotes stripped.
# ---------------------------------------------------------------
$env:JAVA_HOME = $valid
$env:Path = "$env:JAVA_HOME\bin;$env:Path"

Set-Location 'C:\slipperproject\android'

# ---------------------------------------------------------------
# 4) Flush stale Gradle daemons started with an invalid/wrong JDK —
#    they can reopen with old env and confuse the exact error you saw.
# ---------------------------------------------------------------
Write-Output 'Stopping stale Gradle daemons...'
.\gradlew --stop 2>$null | Out-Null

# ---------------------------------------------------------------
# 5) Build.
# ---------------------------------------------------------------
Write-Output "Building with JAVA_HOME = $env:JAVA_HOME"
.\gradlew assembleDebug --console=plain 2>&1 | Select-Object -Last 5
if ($LASTEXITCODE -ne 0) { Write-Output 'BUILD FAILED'; exit 1 }
Write-Output 'BUILD OK — app-debug.apk: C:\slipperproject\android\app\build\outputs\apk\debug\app-debug.apk'

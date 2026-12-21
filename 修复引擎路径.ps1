# Only repair this copy. Run with powershell -NoProfile -File <script> after moving it.
param(
  [string]$EngineDir = (Join-Path $PSScriptRoot 'engine')
)

$ErrorActionPreference = 'Stop'
$engine = (Resolve-Path -LiteralPath $EngineDir).Path.TrimEnd('\')
if ($engine -ne (Join-Path $PSScriptRoot 'engine')) { throw 'Only the adjacent engine directory can be repaired.' }
$venvCfg = Join-Path $engine '.venv\pyvenv.cfg'
$sitePackages = Join-Path $engine '.venv\Lib\site-packages'
$runtimePython = Join-Path $engine 'runtime-python'

if (-not (Test-Path -LiteralPath $venvCfg)) { throw "Missing: $venvCfg" }
if (-not (Test-Path -LiteralPath (Join-Path $runtimePython 'python.exe'))) { throw "Missing runtime: $runtimePython" }

# Keep the redirector and editable packages under the same root.
$utf8 = [System.Text.UTF8Encoding]::new($false)
$cfg = [System.IO.File]::ReadAllLines($venvCfg, $utf8)
for ($i = 0; $i -lt $cfg.Length; $i++) {
  if ($cfg[$i] -match '^home\s*=') { $cfg[$i] = 'home = ' + $runtimePython }
}
[System.IO.File]::WriteAllLines($venvCfg, $cfg, $utf8)
Write-Host "pyvenv.cfg home -> $runtimePython"

$fixed = 0
Get-ChildItem -LiteralPath $sitePackages -Filter '_editable_impl_astronverse_*.pth' | ForEach-Object {
  $content = [System.IO.File]::ReadAllText($_.FullName, $utf8).Trim()
  if ($content -match '\\engine\\((?:components|servers|shared)\\[^\r\n]+)$') {
    $suffix = $Matches[1]
    $newPath = Join-Path $engine $suffix
    if (-not (Test-Path -LiteralPath $newPath -PathType Container)) { throw "Missing module: $newPath" }
    if ($newPath -ne $content) {
      [System.IO.File]::WriteAllText($_.FullName, $newPath + "`n", $utf8)
      $fixed++
    }
  } else { throw "Unexpected module path in $($_.Name)" }
}
Write-Host "Updated $fixed .pth files"

$pythonExe = Join-Path $engine '.venv\Scripts\python.exe'
& $pythonExe -I -B --version
if ($LASTEXITCODE -ne 0) { throw "Python check failed: $LASTEXITCODE" }
Write-Host "Python ready: $pythonExe" -ForegroundColor Green

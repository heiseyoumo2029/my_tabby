# Only used on disposable Windows CI runners. Always launch the ZIP users receive.
param([Parameter(Mandatory)][string]$ZipPath, [switch]$CheckMarkdown)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid().ToString())
7z x $ZipPath "-o$root/package" -y -bso0
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm install --prefix "$root/probe" --no-save --no-package-lock puppeteer-core@24.10.2
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:NODE_PATH = "$root/probe/node_modules"
$exe = (Get-ChildItem "$root/package" -Recurse -File -Filter Tabby.exe | Select-Object -First 1).FullName
if (!$exe) { throw 'Tabby.exe missing' }
$extra = @()
if ($CheckMarkdown) { $extra += '--check-markdown' }
node "$PSScriptRoot/check-windows-startup.cjs" "$exe" @extra
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($CheckMarkdown) { node "$PSScriptRoot/check-windows-startup.cjs" "$exe" --check-safe }
exit $LASTEXITCODE

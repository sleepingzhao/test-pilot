# Run pnpm with dependencies, browser binaries and temporary files inside this checkout.
# Examples: .\scripts\local.ps1 install --frozen-lockfile
#           .\scripts\local.ps1 --filter @testpilot/runner-web exec playwright install chromium
#           .\scripts\local.ps1 start
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$localPaths = @{
    TMP = "$root\tmp"
    TEMP = "$root\tmp"
    TMPDIR = "$root\tmp"
    COREPACK_HOME = "$root\.cache\corepack"
    XDG_CACHE_HOME = "$root\.cache"
    npm_config_cache = "$root\.cache\npm"
    npm_config_store_dir = "$root\.cache\pnpm-store"
    PLAYWRIGHT_BROWSERS_PATH = "$root\.playwright"
}
$previous = @{}
Push-Location -LiteralPath $root
try {
    New-Item -ItemType Directory -Path "$root\tmp" -Force | Out-Null
    foreach ($item in $localPaths.GetEnumerator()) {
        $old = [Environment]::GetEnvironmentVariable($item.Key)
        $previous[$item.Key] = if ($null -eq $old) { [NullString]::Value } else { $old }
        [Environment]::SetEnvironmentVariable($item.Key, $item.Value)
    }
    & pnpm @args
    exit $LASTEXITCODE
} finally {
    foreach ($item in $previous.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($item.Key, $item.Value)
    }
    Pop-Location
}

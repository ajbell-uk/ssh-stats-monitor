# Installs the built .vsix onto the remote host.
#
# `code --remote ssh-remote+<host> --install-extension` installs into the LOCAL
# extension dir, which is useless for a workspace-kind extension. The server's own
# code-server CLI is what writes into ~/.vscode-server/extensions on the remote.

param(
  [string]$RemoteHost = 'centralad'
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$vsix = Join-Path $root "dist\vsix\$($pkg.name)-$($pkg.version).vsix"
if (-not (Test-Path -LiteralPath $vsix)) { throw "no vsix at $vsix - run npm run package" }

$name = Split-Path -Leaf $vsix
Write-Output "copying $name -> ${RemoteHost}:/tmp/"
& scp -o BatchMode=yes $vsix "${RemoteHost}:/tmp/$name"
if ($LASTEXITCODE -ne 0) { throw "scp failed" }

$remote = @"
set -e
CS=`$(ls -d `$HOME/.vscode-server/cli/servers/Stable-*/server/bin/code-server 2>/dev/null | head -1)
[ -n "`$CS" ] || { echo "no code-server on remote - open a Remote-SSH window once first"; exit 1; }
"`$CS" --install-extension "/tmp/$name" --force
rm -f "/tmp/$name"
"@

& ssh -o BatchMode=yes $RemoteHost $remote
if ($LASTEXITCODE -ne 0) { throw "remote install failed" }

Write-Output ""
Write-Output "installed on $RemoteHost - run 'Developer: Reload Window' in the Remote-SSH window"

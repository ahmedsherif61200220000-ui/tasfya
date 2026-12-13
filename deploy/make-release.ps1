# On the Windows PC: run the tests, then pack the committed code into tasfya-<version>.tar.gz
# (only what is committed in Git: never the data, keys or local files).
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
if (git status --porcelain) { throw 'Uncommitted changes: commit first.' }
node --test test/
if ($LASTEXITCODE -ne 0) { throw 'Tests failed: no release.' }
$v = (Get-Content package.json -Raw | ConvertFrom-Json).version
git archive --format=tar.gz --prefix="tasfya-$v/" -o "tasfya-$v.tar.gz" HEAD
Get-FileHash "tasfya-$v.tar.gz" -Algorithm SHA256 | Format-List

# Compile smoke test boom sample library (Windows). Prefer MSVC (locate vcvars64 via vswhere), fall back to MinGW gcc.
# Usage: ./build.ps1 -Out <Output directory>
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Stop'

$Out = [System.IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$src = Join-Path $PSScriptRoot 'boom.c'

# Name → Macro
$variants = [ordered]@{
  'boom-ill'      = @('BOOM_ILL')
  'boom-segv'     = @()
  'boom-abort'    = @('BOOM_ABORT')
  'boom-ill-init' = @('BOOM_ILL', 'BOOM_ON_LOAD')
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = $null
if (Test-Path $vswhere) {
  $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
}

if ($vs) {
  Write-Host "Use MSVC: $vs"
  $vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
  $lines = @('@echo off', "call `"$vcvars`" >nul", 'if errorlevel 1 exit /b 1')
  foreach ($name in $variants.Keys) {
    # /MD: match real addon (CMake default) using dynamic CRT so abort() uses system ucrtbase
    $defs = ($variants[$name] | ForEach-Object { "/D$_" }) -join ' '
    $lines += "cl /nologo /LD /MD $defs `"$src`" /Fe:`"$Out\$name.node`" /Fo:`"$Out\$name.obj`""
    $lines += 'if errorlevel 1 exit /b 1'
  }
  $bat = Join-Path $Out 'build-boom.bat'
  $lines | Set-Content -Encoding ascii $bat
  & $bat
  if ($LASTEXITCODE -ne 0) { throw "cl Compilation failed: $LASTEXITCODE" }
} else {
  Write-Host 'MSVC not found, falling back to MinGW gcc'
  foreach ($name in $variants.Keys) {
    $defs = $variants[$name] | ForEach-Object { "-D$_" }
    & gcc -shared @defs -o "$Out\$name.node" $src
    if ($LASTEXITCODE -ne 0) { throw "gcc Compilation failed: $name" }
  }
}

Get-ChildItem $Out -Filter *.node | Format-Table Name, Length

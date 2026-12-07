# Builds the .vsix without vsce.
#
# vsce pulls in undici, which needs Node >= 18; this repo is built on Node 16.
# A .vsix is just an OPC zip, so we assemble it directly. Note that .NET Framework's
# ZipFile.CreateFromDirectory writes backslash entry names, which VS Code will not
# read — the entries below are written with explicit forward slashes.

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$vsix = Join-Path $root "$($pkg.name)-$($pkg.version).vsix"
$stage = Join-Path ([System.IO.Path]::GetTempPath()) "vsix-$($pkg.name)-$($pkg.version)"

if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'extension\out') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'extension\media') | Out-Null

Copy-Item (Join-Path $root 'package.json') -Destination (Join-Path $stage 'extension') -Force
Copy-Item (Join-Path $root 'README.md')    -Destination (Join-Path $stage 'extension') -Force
# Renamed on the way in: OPC declares content types by file extension, and an
# extensionless part has none to declare.
Copy-Item (Join-Path $root 'LICENSE') -Destination (Join-Path $stage 'extension\LICENSE.txt') -Force
Copy-Item (Join-Path $root 'out\*.js')     -Destination (Join-Path $stage 'extension\out') -Force
Copy-Item (Join-Path $root 'media\*')      -Destination (Join-Path $stage 'extension\media') -Recurse -Force

$desc = [System.Security.SecurityElement]::Escape($pkg.description)
@"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="$($pkg.name)" Version="$($pkg.version)" Publisher="$($pkg.publisher)" />
    <DisplayName>$($pkg.displayName)</DisplayName>
    <Description xml:space="preserve">$desc</Description>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$($pkg.engines.vscode)" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
  </Assets>
</PackageManifest>
"@ | Set-Content -LiteralPath (Join-Path $stage 'extension.vsixmanifest') -Encoding utf8

@"
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="xml" ContentType="text/xml" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="css" ContentType="text/css" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="txt" ContentType="text/plain" />
</Types>
"@ | Set-Content -LiteralPath (Join-Path $stage '[Content_Types].xml') -Encoding utf8

if (Test-Path -LiteralPath $vsix) { [System.IO.File]::Delete($vsix) }
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$bs = [char]92
$fs = [char]47
$zip = [System.IO.Compression.ZipFile]::Open($vsix, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($f in (Get-ChildItem -LiteralPath $stage -Recurse -File)) {
    $rel = $f.FullName.Substring($stage.Length + 1).Replace($bs, $fs)
    $entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
    $es = $entry.Open()
    $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
    $es.Write($bytes, 0, $bytes.Length)
    $es.Dispose()
  }
} finally { $zip.Dispose() }

Remove-Item -LiteralPath $stage -Recurse -Force
Write-Output "built $vsix"

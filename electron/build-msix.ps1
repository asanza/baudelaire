param(
  [string]$UnpackedDir = "release/win-unpacked",
  [string]$OutDir = "release"
)

$ErrorActionPreference = "Stop"

$pkg = Get-Content -Raw -Path "package.json" | ConvertFrom-Json
$rawVersion = if ($pkg.version) { [string]$pkg.version } else { "1.0.0" }
$verParts = ($rawVersion -replace '[^0-9.]', '').Split('.') | Where-Object { $_ -ne '' }
$major = if ($verParts.Count -ge 1) { $verParts[0] } else { "1" }
$minor = if ($verParts.Count -ge 2) { $verParts[1] } else { "0" }
$patch = if ($verParts.Count -ge 3) { $verParts[2] } else { "0" }
$msixVersion = "$major.$minor.$patch.0"

if (-not (Test-Path (Join-Path $UnpackedDir "Baudelaire.exe"))) {
  throw "Expected unpacked app at '$UnpackedDir/Baudelaire.exe'. Run electron-builder --win first."
}

$identityName = if ($env:MS_STORE_IDENTITY_NAME) { $env:MS_STORE_IDENTITY_NAME } else { "Baudelaire.SerialWorkbench" }
$publisher = if ($env:MS_STORE_PUBLISHER) { $env:MS_STORE_PUBLISHER } else { "CN=00000000-0000-0000-0000-000000000000" }
$publisherDisplayName = if ($env:MS_STORE_PUBLISHER_DISPLAY_NAME) { $env:MS_STORE_PUBLISHER_DISPLAY_NAME } else { "Baudelaire Contributors" }

function Escape-Xml([string]$val) {
  return [System.Security.SecurityElement]::Escape($val)
}

$stagingDir = Join-Path $OutDir "msix-staging"
if (Test-Path $stagingDir) {
  Remove-Item -Recurse -Force $stagingDir
}
New-Item -ItemType Directory -Path $stagingDir | Out-Null
Copy-Item -Path (Join-Path $UnpackedDir "*") -Destination $stagingDir -Recurse -Force

$assetsDir = Join-Path $stagingDir "Assets"
New-Item -ItemType Directory -Path $assetsDir | Out-Null

Add-Type -AssemblyName System.Drawing
$sourceIconPath = (Resolve-Path "electron/icon.png").Path
$srcImg = [System.Drawing.Image]::FromFile($sourceIconPath)

function Save-ResizedPng([System.Drawing.Image]$img, [int]$width, [int]$height, [string]$destPath) {
  $bmp = New-Object System.Drawing.Bitmap($width, $height)
  $bmp.SetResolution(96, 96)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($img, 0, 0, $width, $height)
  $g.Dispose()
  $bmp.Save($destPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

try {
  Save-ResizedPng $srcImg 50 50 (Join-Path $assetsDir "StoreLogo.png")
  Save-ResizedPng $srcImg 44 44 (Join-Path $assetsDir "Square44x44Logo.png")
  Save-ResizedPng $srcImg 150 150 (Join-Path $assetsDir "Square150x150Logo.png")
} finally {
  $srcImg.Dispose()
}

$manifestXml = @"
<?xml version="1.0" encoding="utf-8"?>
<Package
  xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap rescap">

  <Identity
    Name="$(Escape-Xml $identityName)"
    Publisher="$(Escape-Xml $publisher)"
    Version="$msixVersion"
    ProcessorArchitecture="x64" />

  <Properties>
    <DisplayName>Baudelaire</DisplayName>
    <PublisherDisplayName>$(Escape-Xml $publisherDisplayName)</PublisherDisplayName>
    <Description>Industrial serial port terminal, RS-485 bus analyzer, telemetry plotter, Modbus RTU workbench, and IEC 62443-4-2 SL-1 auditor.</Description>
    <Logo>Assets\StoreLogo.png</Logo>
  </Properties>

  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.19041.0" MaxVersionTested="10.0.22621.0" />
  </Dependencies>

  <Resources>
    <Resource Language="en-US" />
  </Resources>

  <Capabilities>
    <rescap:Capability Name="runFullTrust" />
  </Capabilities>

  <Applications>
    <Application
      Id="Baudelaire"
      Executable="Baudelaire.exe"
      EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements
        DisplayName="Baudelaire"
        Description="Serial Port Terminal &amp; RS-485 Analyzer"
        BackgroundColor="transparent"
        Square150x150Logo="Assets\Square150x150Logo.png"
        Square44x44Logo="Assets\Square44x44Logo.png" />
    </Application>
  </Applications>
</Package>
"@

$manifestPath = Join-Path $stagingDir "AppxManifest.xml"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($manifestPath, $manifestXml, $utf8NoBom)

$makeAppxCmd = Get-Command makeappx.exe -ErrorAction SilentlyContinue
if ($makeAppxCmd) {
  $makeAppx = $makeAppxCmd.Source
} else {
  $candidates = Get-ChildItem -Path "C:\Program Files (x86)\Windows Kits\10\bin" -Filter "makeappx.exe" -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\x64\\' } |
    Sort-Object FullName -Descending
  if (-not $candidates -or $candidates.Count -eq 0) {
    throw "Unable to locate makeappx.exe from Windows 10/11 SDK."
  }
  $makeAppx = $candidates[0].FullName
}

$msixPath = Join-Path $OutDir "Baudelaire-$rawVersion-x64.msix"
if (Test-Path $msixPath) {
  Remove-Item -Force $msixPath
}

Write-Host "Packaging MSIX via $makeAppx -> $msixPath"
& $makeAppx pack /o /d $stagingDir /p $msixPath
if ($LASTEXITCODE -ne 0) {
  throw "makeappx.exe failed with exit code $LASTEXITCODE"
}

Remove-Item -Recurse -Force $stagingDir
Write-Host "Created MSIX package: $msixPath"

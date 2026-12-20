# Optional local x64 build. No package restore, copying vendor binaries or machine-wide registration.
param([Parameter(Mandatory = $true)][string]$SdkDirectory)

$ErrorActionPreference = 'Stop'
if (![Environment]::Is64BitProcess) { throw 'Use 64-bit Windows PowerShell' }
if ($SdkDirectory -notmatch '^[A-Za-z]:[\\/]') { throw 'Provide an absolute local SDK folder' }
$compiler = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$core = Join-Path $SdkDirectory 'Microsoft.Web.WebView2.Core.dll'
$loader = Join-Path $SdkDirectory 'WebView2Loader.dll'
foreach ($file in $core, $loader) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing WebView2 file: $file" }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
        throw "Expected a valid Microsoft signature: $file"
    }
}
$assembly = [Reflection.AssemblyName]::GetAssemblyName($core)
$token = [BitConverter]::ToString($assembly.GetPublicKeyToken()).Replace('-', '').ToLowerInvariant()
if ($assembly.Name -ne 'Microsoft.Web.WebView2.Core' -or $token -ne '2a8ab48044d2601e') {
    throw 'Expected the Microsoft WebView2 .NET Framework SDK assembly'
}
$pe = [IO.File]::ReadAllBytes($loader)
if ([BitConverter]::ToUInt16($pe, [BitConverter]::ToInt32($pe, 60) + 4) -ne 0x8664) {
    throw 'Expected the x64 WebView2Loader.dll'
}

$parent = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\dist\native\windows'))
$destination = Join-Path $parent 'OpenCuaSurface'
if (Test-Path -LiteralPath $destination) { throw "Refusing to replace an existing build: $destination" }
$stage = Join-Path $parent ('surface-build-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
try {
    $exe = Join-Path $stage 'OpenCuaSurface.exe'
    $program = Join-Path $PSScriptRoot 'Program.cs'
    $protocol = Join-Path $PSScriptRoot 'SurfaceProtocol.cs'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /define:NETFRAMEWORK "/out:$exe" `
        "/reference:$core" /reference:System.Web.Extensions.dll /reference:System.Drawing.dll `
        /reference:System.Windows.Forms.dll $program $protocol
    if ($LASTEXITCODE -ne 0) { throw "C# compiler failed: $LASTEXITCODE" }

    # Bind the strong-named assembly in place. The controller selects its loader from that same folder.
    $href = [Security.SecurityElement]::Escape(([uri]$core).AbsoluteUri)
    $config = @"
<configuration>
  <startup><supportedRuntime version="v4.0" sku=".NETFramework,Version=v4.8" /></startup>
  <runtime>
    <assemblyBinding xmlns="urn:schemas-microsoft-com:asm.v1">
      <dependentAssembly>
        <assemblyIdentity name="Microsoft.Web.WebView2.Core" publicKeyToken="$token" culture="neutral" />
        <codeBase version="$($assembly.Version)" href="$href" />
      </dependentAssembly>
    </assemblyBinding>
  </runtime>
</configuration>
"@
    [IO.File]::WriteAllText("$exe.config", $config)
    [IO.Directory]::Move($stage, $destination)
    Write-Output "Built local x64 OpenCuaSurface using Microsoft.Web.WebView2.Core $($assembly.Version)"
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}

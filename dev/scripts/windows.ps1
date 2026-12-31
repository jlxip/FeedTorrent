param(
    [ValidateSet('key', 'deps', 'build', 'native', 'ui')]
    [string] $Mode = 'build'
)
$ErrorActionPreference = 'Stop'
Set-Location (Resolve-Path "$PSScriptRoot\..\..")
$root = (Get-Location).Path
$target = 'x86_64-pc-windows-msvc'
$tools = "$root\.tools\windows"
$env:OPENSSL_ROOT_DIR = "$tools\openssl"
$env:BOOST_ROOT = "$tools\boost_1_89_0"
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS = '-Ctarget-feature=+crt-static'
$env:NATIVE_CACHE_TARGET = 'windows-amd64'

function Invoke-Checked {
    # Named parameters would consume native options such as cargo's -p.
    $program = $args[0]
    $arguments = @($args | Select-Object -Skip 1)
    & $program @arguments
    if ($LASTEXITCODE -ne 0) { throw "$program $arguments failed ($LASTEXITCODE)" }
}

function Initialize-Compiler {
    if (!$env:VCToolsInstallDir) {
        $vswhere = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFilesX86'), 'Microsoft Visual Studio\Installer\vswhere.exe')
        $vs = Invoke-Checked $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if (!$vs) { throw 'MSVC x64 build tools not found' }
        # Keep the Visual Studio path out of cmd's nested quoting rules.
        Push-Location -LiteralPath "$vs\VC\Auxiliary\Build"
        try {
            $variables = Invoke-Checked cmd.exe /d /s /c 'call .\vcvars64.bat >nul && set'
        } finally { Pop-Location }
        foreach ($line in $variables) {
            if ($line -match '^([^=]+)=(.*)$') {
                [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
            }
        }
    }
    if ($env:VSCMD_ARG_TGT_ARCH -ne 'x64') { throw 'Expected MSVC x64' }
    Get-Command cl.exe, link.exe, dumpbin.exe, cmake.exe, ninja.exe | Out-Null
}

function Get-Source($Url, $Sha) {
    $file = "$tools\$([IO.Path]::GetFileName($Url))"
    if (!(Test-Path -LiteralPath $file)) {
        Invoke-Checked curl.exe --fail --location --proto '=https' --output "$file.part" $Url
        Move-Item -LiteralPath "$file.part" -Destination $file
    }
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Sha) {
        throw "Unexpected SHA-256 for $file"
    }
    return $file
}

function Install-Libraries {
    Invoke-Checked $bash dev/scripts/native-deps.sh --verify-source
    $key = Invoke-Checked node dev/ci/native-cache-key.mjs
    $stamp = "$tools\key"
    $ready = (Test-Path $stamp) -and ((Get-Content $stamp -Raw).Trim() -eq $key)
    if (!$ready) {
        New-Item -ItemType Directory -Force $tools | Out-Null
        $boost = Get-Source 'https://archives.boost.io/release/1.89.0/source/boost_1_89_0.tar.gz' '9de758db755e8330a01d995b0a24d09798048400ac25c03fc5ea9be364b13c93'
        $ssl = Get-Source 'https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz' '809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03'
        foreach ($dir in @("$tools\openssl-3.5.10", $env:OPENSSL_ROOT_DIR, $env:BOOST_ROOT, '.tools\libtorrent-build', '.tools\native')) {
            if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
        }
        Invoke-Checked tar.exe -xzf $boost -C $tools boost_1_89_0/boost
        Invoke-Checked tar.exe -xzf $ssl -C $tools
        Push-Location "$tools\openssl-3.5.10"
        try {
            Invoke-Checked perl.exe Configure VC-WIN64A no-shared no-asm no-tests "--prefix=$env:OPENSSL_ROOT_DIR" --libdir=lib
            Invoke-Checked nmake.exe /nologo install_sw
            Copy-Item LICENSE.txt $env:OPENSSL_ROOT_DIR
            Copy-Item apps\openssl.cnf $env:OPENSSL_ROOT_DIR
        } finally { Pop-Location }
        # CMake detects the localized /showIncludes prefix using the input
        # code page. Ninja must see the same bytes from cl on output.
        $savedConsoleInput = [Console]::InputEncoding
        $savedConsoleOutput = [Console]::OutputEncoding
        try {
            [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
            [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
            Invoke-Checked $bash dev/scripts/native-deps.sh
        } finally {
            [Console]::OutputEncoding = $savedConsoleOutput
            [Console]::InputEncoding = $savedConsoleInput
        }
    }
    $cache = Get-Content '.tools\libtorrent-build\CMakeCache.txt'
    $prefix = $root.Replace('\', '/')
    foreach ($line in @("CMAKE_INSTALL_PREFIX:PATH=$prefix/.tools/native", 'webtorrent:BOOL=ON', 'static_runtime:BOOL=ON')) {
        if ($cache -notcontains $line) { throw "Missing native cache entry $line" }
    }
    $interface = Get-Content '.tools\native\lib\msvc-interface.txt'
    $archives = @($interface -match '^archive=')
    $tls = @($interface -match '^tls=')
    if ($archives.Count -ne 4 -or $tls.Count -ne 2) { throw 'Incomplete static library interface' }
    $inputs = @('.tools\native\include\libtorrent\version.hpp', "$env:BOOST_ROOT\boost\version.hpp", "$env:OPENSSL_ROOT_DIR\include\openssl\opensslv.h", "$env:OPENSSL_ROOT_DIR\LICENSE.txt")
    $inputs += $archives -replace '^archive=', '.tools\native\lib\'
    $inputs += $tls -replace '^tls=', ''
    foreach ($file in $inputs) {
        if (!(Get-Item -LiteralPath $file).Length) { throw "Empty library input $file" }
    }
    if (!$ready) { Set-Content -LiteralPath $stamp -Encoding ascii -Value $key }
}

$gitRoot = Resolve-Path "$(Invoke-Checked git --exec-path)\..\..\.."
$bash = "$gitRoot\bin\bash.exe"
$env:PATH += ";$gitRoot\usr\bin"
if ($Mode -ne 'ui') {
    Initialize-Compiler
    if ($Mode -eq 'key') {
        Invoke-Checked node dev/ci/native-cache-key.mjs
        return
    }
    Install-Libraries
    if ($Mode -eq 'deps') { return }
    if ($Mode -eq 'build') { Invoke-Checked rustup target add wasm32-unknown-unknown --toolchain 1.95.0 }
    Invoke-Checked cargo fetch --locked
}
Invoke-Checked npm.cmd ci --prefix dev --ignore-scripts
if ($Mode -ne 'ui') { Invoke-Checked $bash dev/scripts/web.sh }

if ($Mode -eq 'build') {
    Invoke-Checked cargo build --locked --release --target $target -p feedtorrent
    New-Item -ItemType Directory -Force target\release | Out-Null
    Copy-Item "target\$target\release\feedtorrent.exe" target\release\feedtorrent.exe -Force
    Invoke-Checked node dev/scripts/licenses.mjs
    Invoke-Checked node dev/scripts/client.mjs
    Invoke-Checked node dev/scripts/browser.mjs --assets-prepared
    Invoke-Checked node dev/ci/prebuilt.mjs create
    Invoke-Checked node dev/ci/package.mjs
} else {
    Invoke-Checked node dev/ci/prebuilt.mjs verify
    Invoke-Checked $bash dev/scripts/test-deps.sh
    if ($Mode -eq 'native') {
        $env:PATH = "$env:OPENSSL_ROOT_DIR\bin;$env:PATH"
        $env:OPENSSL_CONF = "$env:OPENSSL_ROOT_DIR\openssl.cnf"
        Invoke-Checked cargo test --locked --release --target $target --workspace --lib --bins
        Invoke-Checked node dev/tests/network.mjs --cases=network
        foreach ($suite in @('program-version', 'first-run', 'windows-portable', 'storage', 'replica-identity', 'key-vault', 'publishing', 'tls', 'webtorrent', 'application-updates')) {
            Invoke-Checked node "dev/tests/$suite.mjs"
        }
    } else {
        Invoke-Checked node dev/scripts/ui.mjs --project=chrome first-run.spec.ts library.spec.ts storage.spec.ts keys.spec.ts publishing.spec.ts application-updates.spec.ts
    }
    Invoke-Checked node dev/ci/prebuilt.mjs verify
}

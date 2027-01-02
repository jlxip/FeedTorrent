use std::path::{Path, PathBuf};

fn unix(root: &Path) -> pkg_config::Library {
    let prefix = root.join("../../../.tools/native/lib/pkgconfig");
    let extra = std::env::var("PKG_CONFIG_PATH").unwrap_or_default();
    std::env::set_var("PKG_CONFIG_PATH", format!("{}:{}", prefix.display(), extra));
    let mut lib = pkg_config::Config::new()
        .atleast_version("2.1.2")
        .statik(true)
        .print_system_libs(true)
        .cargo_metadata(false)
        .probe("libtorrent-rasterbar")
        .expect("Run make to prepare the interface and libtorrent first");
    // libtorrent's .pc omits the WebRTC static archives exported by its CMake
    // target. Include the pinned transport stack explicitly, ahead of TLS.
    let index = lib
        .libs
        .iter()
        .position(|n| n == "torrent-rasterbar")
        .unwrap()
        + 1;
    lib.libs.splice(
        index..index,
        ["datachannel-static", "juice-static", "usrsctp"].map(String::from),
    );
    for path in &lib.link_paths {
        println!("cargo:rustc-link-search=native={}", path.display());
    }
    for name in &lib.libs {
        let pinned = matches!(
            name.as_str(),
            "torrent-rasterbar" | "datachannel-static" | "juice-static" | "usrsctp"
        );
        let tls = matches!(name.as_str(), "ssl" | "crypto");
        let kind = if pinned || tls { "static" } else { "dylib" };
        println!("cargo:rustc-link-lib={kind}={name}");
        if kind == "static" {
            // Track the first matching archive in the same search order as the linker.
            if let Some(archive) = lib
                .link_paths
                .iter()
                .map(|path| path.join(format!("lib{name}.a")))
                .find(|path| path.is_file())
            {
                println!("cargo:rerun-if-changed={}", archive.display());
            }
        }
    }
    for path in &lib.framework_paths {
        println!("cargo:rustc-link-search=framework={}", path.display());
    }
    for name in &lib.frameworks {
        println!("cargo:rustc-link-lib=framework={name}");
    }
    for path in &lib.link_files {
        println!("cargo:rustc-link-arg={}", path.display());
        println!("cargo:rerun-if-changed={}", path.display());
    }
    for args in &lib.ld_args {
        println!("cargo:rustc-link-arg=-Wl,{}", args.join(","));
    }

    lib
}

fn msvc(build: &mut cc::Build, root: &Path) {
    let prefix = root.join("../../../.tools/native");
    let lib = prefix.join("lib");
    let interface = lib.join("msvc-interface.txt");
    println!("cargo:rerun-if-changed={}", interface.display());
    build
        .include(prefix.join("include"))
        .static_crt(true)
        .flag("/bigobj")
        .flag("/utf-8")
        .flag("/Zc:__cplusplus")
        .flag("/EHsc")
        .define("_WIN32_WINNT", "0x0A00")
        .define("NOMINMAX", None);
    let inputs = std::fs::read_to_string(interface)
        .expect("Prepare the static Windows dependencies with dev/scripts/windows.ps1");
    for line in inputs.lines() {
        let (kind, value) = line.split_once('=').expect("Invalid CMake interface");
        match kind {
            "include" => {
                build.include(value);
            }
            "define" => {
                let (name, value) = value
                    .split_once('=')
                    .map_or((value, None), |(n, v)| (n, Some(v)));
                build.define(name, value);
            }
            "archive" | "tls" => {
                let path = lib.join(value);
                assert!(
                    path.is_file() && path.extension().is_some_and(|ext| ext == "lib"),
                    "Missing static archive: {}",
                    path.display()
                );
                println!("cargo:rerun-if-changed={}", path.display());
                println!(
                    "cargo:rustc-link-search=native={}",
                    path.parent().unwrap().display()
                );
                println!(
                    "cargo:rustc-link-lib=static={}",
                    path.file_stem().unwrap().to_str().unwrap()
                );
            }
            _ => panic!("Invalid CMake interface: {kind}"),
        }
    }
    for system in [
        "bcrypt", "mswsock", "ws2_32", "iphlpapi", "crypt32", "advapi32", "user32", "gdi32",
    ] {
        println!("cargo:rustc-link-lib={system}");
    }
}

fn main() {
    let root = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let mut build = cxx_build::bridge("src/bridge.rs");
    let version = format!("\"{}\"", std::env::var("CARGO_PKG_VERSION").unwrap());
    build.define("FEEDTORRENT_VERSION", version.as_str());
    build.file("src/native/engine.cc").include(".").std("c++17");
    if std::env::var("TARGET").unwrap() == "x86_64-pc-windows-msvc" {
        assert!(
            std::env::var("CARGO_CFG_TARGET_FEATURE")
                .unwrap()
                .split(',')
                .any(|f| f == "crt-static"),
            "Use +crt-static for Windows"
        );
        msvc(&mut build, &root);
    } else {
        let lib = unix(&root);
        for path in lib.include_paths {
            build.include(path);
        }
        for (name, value) in lib.defines {
            build.define(&name, value.as_deref());
        }
    }
    build.compile("feedtorrent-bridge");
    println!("cargo:rerun-if-changed=src/bridge.rs");
    println!("cargo:rerun-if-changed=src/native/engine.h");
    println!("cargo:rerun-if-changed=src/native/filesystem_path.h");
    println!("cargo:rerun-if-changed=src/native/engine.cc");
    println!("cargo:rerun-if-changed=src/native/ice_ports.h");
    println!("cargo:rerun-if-changed=src/native/replica_windows.h");
    println!("cargo:rerun-if-changed=src/native/metadata_gate.h");
    println!("cargo:rerun-if-changed=src/native/peer_history.h");
    println!("cargo:rerun-if-changed=src/native/replica_identity.h");
    println!("cargo:rerun-if-changed=src/native/dht_bridge.h");
    println!("cargo:rerun-if-changed=../../../Cargo.toml");
}

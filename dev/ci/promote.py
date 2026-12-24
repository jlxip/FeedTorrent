"""Promote a successful main build without compiling or executing its binaries."""
import copy
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import zipfile
from datetime import datetime, timezone
from urllib.parse import urlencode
from urllib.request import Request, build_opener, HTTPRedirectHandler

WINDOWS = "windows-amd64"
TARGETS = ("macos-arm64", "linux-amd64", "openbsd-8.0-amd64", WINDOWS)
JOBS = (*TARGETS, "linux-ui-build", "linux-ui-chrome", "linux-ui-firefox",
        "linux-ui-webkit", "linux-package", "macos-build", "macos-native", "macos-ui",
        "windows-build", "windows-native", "windows-ui")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def pages(get, path, key, **query):
    result = []
    page = 1
    while True:
        items = get(path + "?" + urlencode(dict(query, per_page=100, page=page)))[key]
        result.extend(items)
        if len(items) < 100:
            return result
        page += 1


def select_build(repo, commit, get, now=None):
    now = now or datetime.now(timezone.utc)
    runs = pages(get, "/actions/workflows/build.yml/runs", "workflow_runs",
                 branch="main", event="push", head_sha=commit, status="success")
    for run in runs:
        if not (run["head_sha"] == commit and run["head_branch"] == "main"
                and run["event"] == "push" and run["status"] == "completed"
                and run["conclusion"] == "success"
                and run["path"] == ".github/workflows/build.yml"
                and run["head_repository"]["full_name"].lower() == repo.lower()):
            continue
        run_id = run["id"]
        jobs = pages(get, f"/actions/runs/{run_id}/jobs", "jobs", filter="latest")
        required = [[job for job in jobs if job["name"] == name] for name in JOBS]
        if not all(len(matches) == 1 and matches[0]["status"] == "completed"
                   and matches[0]["conclusion"] == "success" for matches in required):
            continue
        artifacts = pages(get, f"/actions/runs/{run_id}/artifacts", "artifacts")
        selected = []
        for name in (*("feedtorrent-" + target for target in TARGETS), "linux-web-static"):
            matches = [a for a in artifacts if a["name"] == name]
            if len(matches) != 1:
                break
            artifact = matches[0]
            if (artifact["expired"] or artifact["size_in_bytes"] <= 0
                    or datetime.fromisoformat(artifact["expires_at"].replace("Z", "+00:00")) <= now
                    or artifact["workflow_run"]["id"] != run_id
                    or artifact["workflow_run"]["head_sha"] != commit):
                break
            selected.append(artifact["id"])
        if len(selected) == len(TARGETS) + 1 and len(set(selected)) == len(selected):
            return {"run_id": run_id, "run_url": run["html_url"],
                    "artifact_ids": selected[:-1], "web_artifact_id": selected[-1]}
    raise RuntimeError(f"No complete successful main/push build with native and Web artifacts for {commit}. "
                       "Let main finish successfully (or rebuild main if artifacts expired), then rerun this release workflow.")


REQUIRED = ("BUILD-INFO.json", "THIRD_PARTY.json", "licenses/FEEDTORRENT-LICENSE",
            "licenses/FEEDTORRENT-BEP-LICENSE")


def write_windows(path, root, files):
    # Seekable output, regular files only, no data descriptors or extra fields.
    with zipfile.ZipFile(path, "w", allowZip64=False) as archive:
        for name, data in files:
            member = zipfile.ZipInfo(root + "/" + name)
            member.create_system = 3
            member.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(member, data, compress_type=zipfile.ZIP_DEFLATED)


def read_windows(path, root):
    require(path.stat().st_size <= 256 * 1024**2, "ZIP package too large")
    files, aliases, folders = {}, set(), {}
    with zipfile.ZipFile(path) as archive, path.open("rb") as source:
        offset = 0
        require(not archive.comment and len(archive.infolist()) <= 10000
                and sum(m.file_size for m in archive.infolist()) <= 1024**3, "Invalid ZIP limits")
        for member in archive.infolist():
            original = member.orig_filename
            parts = original.split("/")
            require(original == member.filename and not member.is_dir()
                    and member.compress_type == zipfile.ZIP_DEFLATED
                    and not (member.flag_bits or member.extra or member.comment)
                    and stat.S_ISREG(member.external_attr >> 16)
                    and not (member.external_attr & 0x410), f"Invalid ZIP file: {original}")
            require(parts[0] == root and len(parts) >= 2
                    and all(re.fullmatch(r"[a-zA-Z0-9._+-]{1,255}", part) and not part.endswith(".")
                            and not re.fullmatch(r"CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]", part.split(".")[0].upper())
                            for part in parts), f"Unsafe ZIP path: {original}")
            source.seek(offset)
            header = source.read(30)
            encoded = original.encode("ascii")
            require(member.header_offset == offset and header[:4] == b"PK\x03\x04"
                    and header[6:10] == b"\x00\x00\x08\x00"
                    and int.from_bytes(header[14:18], "little") == member.CRC
                    and int.from_bytes(header[18:22], "little") == member.compress_size
                    and int.from_bytes(header[22:26], "little") == member.file_size
                    and int.from_bytes(header[26:30], "little") == len(encoded)
                    and source.read(len(encoded)) == encoded, f"Inconsistent ZIP header: {original}")
            offset = source.tell() + member.compress_size
            name = "/".join(parts[1:])
            require(len(name) <= 1024 and len(parts) <= 9 and (name in ("feedtorrent.exe", "BUILD-INFO.json", "THIRD_PARTY.json")
                    or name.startswith("licenses/")), f"Unexpected ZIP entry: {original}")
            key = name.lower()
            require(key not in aliases and key not in folders, f"Duplicate ZIP entry: {original}")
            aliases.add(key)
            for i in range(2, len(parts)):
                parent = "/".join(parts[1:i])
                require(parent.lower() not in aliases and folders.setdefault(parent.lower(), parent) == parent,
                        f"Ambiguous ZIP directory: {original}")
            if name in ("BUILD-INFO.json", "THIRD_PARTY.json"):
                require(member.file_size <= 8 * 1024**2, f"Oversized ZIP metadata: {name}")
            files[name] = archive.read(member)
        require(offset == archive.start_dir, "Unexpected bytes between ZIP entries")
    for name in ("feedtorrent.exe", *REQUIRED):
        require(files.get(name), f"Missing package file: {name}")
    binary = files["feedtorrent.exe"]
    pe = int.from_bytes(binary[60:64], "little")
    require(binary.startswith(b"MZ") and pe >= 64 and binary[pe:pe+6] == b"PE\0\0\x64\x86"
            and binary[pe+24:pe+26] == b"\x0b\x02",
            "Expected an x64 Windows executable")
    notices = json.loads(files["THIRD_PARTY.json"])
    require(isinstance(notices, list) and notices
            and all(isinstance(item, dict) and isinstance(item.get("name"), str)
                    and item["name"] for item in notices), "Missing third-party metadata")
    return files


def pack_windows(stage, output):
    def payload():
        for path in sorted(stage.rglob("*")):
            mode = path.lstat().st_mode
            require(stat.S_ISREG(mode) or stat.S_ISDIR(mode), f"Non-regular package entry: {path}")
            if stat.S_ISREG(mode):
                yield path.relative_to(stage).as_posix(), path.read_bytes()

    write_windows(output, stage.name, payload())
    read_windows(output, stage.name)


def inspect_tar(path, root):
    with tarfile.open(path, "r:gz") as archive:
        members = archive.getmembers()
        names = set()
        for member in members:
            name = member.name.rstrip("/")
            parts = name.split("/")
            require(parts[0] == root and all(p not in ("", ".", "..") for p in parts)
                    and not PurePosixPath(name).is_absolute()
                    and (member.isfile() or member.isdir()) and name not in names,
                    f"Unsafe or duplicate archive entry: {member.name}")
            names.add(name)
        for name in ("feedtorrent", *REQUIRED):
            require(root + "/" + name in names and archive.getmember(root + "/" + name).isfile(),
                    f"Missing package file: {name}")
        binary = archive.getmember(root + "/feedtorrent")
        require(stat.S_IMODE(binary.mode) == 0o755, "Executable permissions differ from the tested package")
        info = json.load(archive.extractfile(root + "/BUILD-INFO.json"))
        return info, sha(archive.extractfile(binary).read())


def inspect_package(path, commit, version, target):
    root = f"feedtorrent-{commit[:12]}-{target}"
    checksum = path.with_name(path.name + ".sha256")
    require(stat.S_ISREG(path.lstat().st_mode) and stat.S_ISREG(checksum.lstat().st_mode),
            "Expected regular package and checksum files")
    expected = checksum.read_text()
    require(expected == f"{sha(path.read_bytes())}  {path.name}\n", f"Invalid checksum: {path.name}")
    if target == WINDOWS:
        files = read_windows(path, root)
        info, digest = json.loads(files["BUILD-INFO.json"]), sha(files["feedtorrent.exe"])
    else:
        info, digest = inspect_tar(path, root)
    require(info.get("license") == "GPL-3.0-only", "Wrong native license")
    require(info["commit"] == commit and info["version"] == version and info["target"] == target
            and info["tag"] is None and info["dirty"] is False, "Package commit/version/target/clean state mismatch")
    require(re.fullmatch(r"[0-9a-f]{64}", info["source_sha256"]), "Invalid source hash")
    require(digest == info["binary_sha256"], "Executable hash mismatch")
    return info


def verify_windows(directory, commit, version, manifest, executable):
    name = f"feedtorrent-{commit[:12]}-{WINDOWS}.zip"
    require({p.name for p in directory.iterdir() if p.is_file()} == {name, name + ".sha256"},
            "Expected exactly one Windows package and checksum")
    info = inspect_package(directory / name, commit, version, WINDOWS)
    require(manifest["format"] == 2 and manifest["dirty"] is False
            and all(info[k] == manifest[k] for k in ("commit", "version", "target", "source_sha256", "binary_sha256"))
            and sha(executable.read_bytes()) == info["binary_sha256"], "Windows candidate differs from tested inputs")


def promote_tar(package, output, old_root, new_root, info):
    with tarfile.open(package, "r:gz") as source, tarfile.open(output, "w:gz") as dest:
        for member in source.getmembers():
            changed = copy.copy(member)
            changed.name = new_root + member.name[len(old_root):]
            changed.pax_headers = {}  # Recompute path/size headers for the renamed root.
            data = source.extractfile(member) if member.isfile() else None
            if member.name == old_root + "/BUILD-INFO.json":
                payload = (json.dumps(info, indent=2) + "\n").encode()
                data = io.BytesIO(payload)
                changed.size = len(payload)
            dest.addfile(changed, data)
            if data is not None:
                data.close()
    with tarfile.open(output, "r:gz") as final:
        require(sha(final.extractfile(new_root + "/feedtorrent").read()) == info["binary_sha256"],
                "Promoted executable changed")


def promote_windows(package, output, old_root, new_root, info):
    files = read_windows(package, old_root)
    require(sha(files["feedtorrent.exe"]) == info["binary_sha256"], "Windows executable changed")
    files["BUILD-INFO.json"] = (json.dumps(info, indent=2) + "\n").encode()
    write_windows(output, new_root, files.items())
    require(read_windows(output, new_root) == files, "Promoted Windows package changed")


def suffix(target):
    return ".zip" if target == WINDOWS else ".tar.gz"


def promote_packages(packages, output, plan):
    commit, tag = plan["commit"], plan["tag"]
    require(re.fullmatch(r"[0-9a-f]{40}", commit), "Invalid commit")
    require(re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?", tag), "Invalid release tag")
    require(tag == "v" + plan["version"], "Release tag differs from workspace version")
    expected = {f"feedtorrent-{commit[:12]}-{target}{suffix(target)}" for target in TARGETS}
    require({p.name for p in packages.iterdir()} == expected | {name + ".sha256" for name in expected},
            "Expected exactly four final native packages and their checksums")
    infos = [inspect_package(packages / f"feedtorrent-{commit[:12]}-{target}{suffix(target)}", commit, tag, target)
             for target in TARGETS]
    require(len({info["source_sha256"] for info in infos}) == 1, "Packages have different source hashes")
    output.mkdir(exist_ok=True)
    require(not any(output.iterdir()), "Release output must be empty")
    # Check every package before creating publishable output. Never extract paths from an archive.
    with tempfile.TemporaryDirectory(prefix=".promotion-", dir=output.parent) as temp:
        stage = Path(temp)
        for target, info in zip(TARGETS, infos):
            old_root = f"feedtorrent-{commit[:12]}-{target}"
            new_root = f"feedtorrent-{tag}-{target}"
            name = new_root + suffix(target)
            info = dict(info, tag=tag, promotion={"run_id": plan["run_id"], "run_url": plan["run_url"]})
            promote = promote_windows if target == WINDOWS else promote_tar
            promote(packages / (old_root + suffix(target)), stage / name, old_root, new_root, info)
            (stage / (name + ".sha256")).write_text(f"{sha((stage / name).read_bytes())}  {name}\n")
        for path in stage.iterdir():
            path.replace(output / path.name)


WEB_REQUIRED = ("index.html", "main.js", "browser/entry.js", "browser/feedtorrent.wasm",
                "browser/worker.js", "browser/webtorrent.js", "browser-build.json",
                "LICENSE", "LICENSE-MIT", "THIRD-PARTY-LICENSES.txt")


def web_name(name):
    require(name and not PurePosixPath(name).is_absolute()
            and all(part not in ("", ".", "..") for part in name.split("/")),
            f"Unsafe Web path: {name}")


def verify_web(files, commit, version):
    require(re.fullmatch(r"[0-9a-f]{40}", commit), "Invalid Web commit")
    require(all(files.get(name) for name in WEB_REQUIRED), "Incomplete Web distribution")
    info = json.loads(files["browser-build.json"])
    require(info.get("license") == "GPL-3.0-only", "Wrong Web license")
    require(info["commit"] == commit and info["version"] == version and info["dirty"] is False,
            "Web commit/version/clean state mismatch")
    require(files["browser/feedtorrent.wasm"].startswith(b"\0asm"), "Invalid WebAssembly module")


def read_web(directory, commit, version):
    require(directory.is_dir() and not directory.is_symlink(), "Missing Web distribution")
    files = {}
    for path in sorted(directory.rglob("*")):
        name = path.relative_to(directory).as_posix()
        web_name(name)
        mode = path.lstat().st_mode
        require(stat.S_ISREG(mode) or stat.S_ISDIR(mode), f"Non-regular Web entry: {name}")
        if stat.S_ISREG(mode):
            files[name] = path.read_bytes()
    verify_web(files, commit, version)
    return files


def promote_web(directory, output, plan):
    require(plan["tag"] == "v" + plan["version"], "Web tag differs from workspace version")
    require(re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?", plan["tag"]),
            "Invalid Web release tag")
    files = read_web(directory, plan["commit"], plan["version"])
    output.mkdir(exist_ok=True)
    name = f"feedtorrent-{plan['tag']}-web.tar.gz"
    require(not (output / name).exists() and not (output / (name + ".sha256")).exists(),
            "Web release output already exists")
    with tempfile.TemporaryDirectory(prefix=".web-promotion-", dir=output.parent) as temp:
        package = Path(temp) / name
        with tarfile.open(package, "w:gz") as archive:
            for name_in_web, data in files.items():
                member = tarfile.TarInfo(name_in_web)
                member.size, member.mode = len(data), 0o644
                archive.addfile(member, io.BytesIO(data))
        checksum = package.with_name(package.name + ".sha256")
        checksum.write_text(f"{sha(package.read_bytes())}  {package.name}\n")
        package.replace(output / package.name)
        checksum.replace(output / checksum.name)


def prepare_pages(package, output, commit, version):
    require(package.name == f"feedtorrent-v{version}-web.tar.gz", "Unexpected Web package name")
    checksum = package.with_name(package.name + ".sha256").read_text()
    require(checksum == f"{sha(package.read_bytes())}  {package.name}\n", "Invalid Web checksum")
    files, names = {}, set()
    with tarfile.open(package, "r:gz") as archive:
        for member in archive.getmembers():
            name = member.name.rstrip("/")
            web_name(name)
            require(name not in names and (member.isfile() or member.isdir()),
                    f"Unsafe or duplicate Web archive entry: {member.name}")
            names.add(name)
            if member.isfile():
                files[name] = archive.extractfile(member).read()
    verify_web(files, commit, version)
    require(not output.exists(), "Pages output must not exist")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".pages-", dir=output.parent) as temp:
        stage = Path(temp) / "site"
        stage.mkdir()
        for name, data in files.items():
            path = stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        stage.replace(output)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise RuntimeError("Refusing to redirect authenticated GitHub API request")


def main():
    plan_path = Path(".runtime/promotion.json")
    if sys.argv[1:2] == ["pack-windows"] and len(sys.argv) == 4:
        pack_windows(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1:] == ["verify-windows"]:
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        version = tomllib.loads(Path("Cargo.toml").read_text())["workspace"]["package"]["version"]
        verify_windows(Path("dist"), commit, "v" + version, json.loads(Path(".runtime/ci/prebuilt.json").read_text()),
                       Path("target/release/feedtorrent.exe"))
    elif sys.argv[1:] == ["select"]:
        repo = os.environ["GH_REPO"]
        require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo), "Invalid repository")
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        version = tomllib.loads(Path("Cargo.toml").read_text())["workspace"]["package"]["version"]
        tag = os.environ["RELEASE_TAG"]
        require(tag == "v" + version, "Release tag differs from workspace version")
        opener = build_opener(NoRedirect)

        def get(path):
            request = Request("https://api.github.com/repos/" + repo + path,
                              headers={"Authorization": "Bearer " + os.environ["GH_TOKEN"],
                                       "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
            with opener.open(request, timeout=30) as response:
                return json.load(response)

        selected = select_build(repo, commit, get)
        plan = dict(selected, commit=commit, version=version, tag=tag)
        plan_path.parent.mkdir(exist_ok=True)
        plan_path.write_text(json.dumps(plan, indent=2) + "\n")
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            output.write(f"run-id={selected['run_id']}\nartifact-ids={','.join(map(str, selected['artifact_ids']))}\n"
                         f"web-artifact-id={selected['web_artifact_id']}\n")
        print(f"Promoting {commit} from {selected['run_url']}")
    elif sys.argv[1:] == ["packages"]:
        promote_packages(Path("packages"), Path("dist"), json.loads(plan_path.read_text()))
    elif sys.argv[1:] == ["web"]:
        promote_web(Path(".runtime/web"), Path("dist"), json.loads(plan_path.read_text()))
    elif sys.argv[1:] == ["pages"]:
        version = tomllib.loads(Path("Cargo.toml").read_text())["workspace"]["package"]["version"]
        tag = os.environ["RELEASE_TAG"]
        require(tag == "v" + version, "Pages tag differs from workspace version")
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        prepare_pages(Path("release") / f"feedtorrent-{tag}-web.tar.gz", Path(".runtime/pages"), commit, version)
    else:
        raise RuntimeError("Usage: python3 dev/ci/promote.py select|packages|web|pages|pack-windows STAGE ZIP|verify-windows")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit(str(error))

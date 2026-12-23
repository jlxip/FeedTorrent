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
from datetime import datetime, timezone
from urllib.parse import urlencode
from urllib.request import Request, build_opener, HTTPRedirectHandler

TARGETS = ("macos-arm64", "linux-amd64", "openbsd-8.0-amd64")
JOBS = (*TARGETS, "linux-ui-build", "linux-ui-chrome", "linux-ui-firefox",
        "linux-ui-webkit", "linux-package", "macos-build", "macos-native", "macos-ui")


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
        if len(selected) == len(TARGETS) + 1:
            return {"run_id": run_id, "run_url": run["html_url"],
                    "artifact_ids": selected[:-1], "web_artifact_id": selected[-1]}
    raise RuntimeError(f"No complete successful main/push build with native and Web artifacts for {commit}. "
                       "Let main finish successfully (or rebuild main if artifacts expired), then rerun this release workflow.")


def inspect_package(path, commit, version, target):
    root = f"feedtorrent-{commit[:12]}-{target}"
    expected = path.with_name(path.name + ".sha256").read_text()
    require(expected == f"{sha(path.read_bytes())}  {path.name}\n", f"Invalid checksum: {path.name}")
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
        for name in ("feedtorrent", "BUILD-INFO.json", "THIRD_PARTY.json",
                     "licenses/FEEDTORRENT-LICENSE", "licenses/FEEDTORRENT-BEP-LICENSE"):
            require(root + "/" + name in names and archive.getmember(root + "/" + name).isfile(),
                    f"Missing package file: {name}")
        binary = archive.getmember(root + "/feedtorrent")
        require(stat.S_IMODE(binary.mode) == 0o755, "Executable permissions differ from the tested package")
        info = json.load(archive.extractfile(root + "/BUILD-INFO.json"))
        require(info.get("license") == "GPL-3.0-only", "Wrong native license")
        require(info["commit"] == commit and info["version"] == version and info["target"] == target
                and info["tag"] is None and info["dirty"] is False, "Package commit/version/target/clean state mismatch")
        require(re.fullmatch(r"[0-9a-f]{64}", info["source_sha256"]), "Invalid source hash")
        require(sha(archive.extractfile(binary).read()) == info["binary_sha256"], "Executable hash mismatch")
        return info


def promote_packages(packages, output, plan):
    commit, tag = plan["commit"], plan["tag"]
    require(re.fullmatch(r"[0-9a-f]{40}", commit), "Invalid commit")
    require(re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?", tag), "Invalid release tag")
    require(tag == "v" + plan["version"], "Release tag differs from workspace version")
    expected = {f"feedtorrent-{commit[:12]}-{target}.tar.gz" for target in TARGETS}
    require({p.name for p in packages.iterdir()} == expected | {name + ".sha256" for name in expected},
            "Expected exactly three final packages and their checksums")
    infos = [inspect_package(packages / f"feedtorrent-{commit[:12]}-{target}.tar.gz", commit, tag, target)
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
            name = new_root + ".tar.gz"
            info = dict(info, tag=tag, promotion={"run_id": plan["run_id"], "run_url": plan["run_url"]})
            with tarfile.open(packages / (old_root + ".tar.gz"), "r:gz") as source, tarfile.open(stage / name, "w:gz") as dest:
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
            (stage / (name + ".sha256")).write_text(f"{sha((stage / name).read_bytes())}  {name}\n")
            with tarfile.open(stage / name, "r:gz") as final:
                require(sha(final.extractfile(new_root + "/feedtorrent").read()) == info["binary_sha256"],
                        "Promoted executable changed")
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
    if sys.argv[1:] == ["select"]:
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
        raise RuntimeError("Usage: python3 dev/ci/promote.py select|packages|web|pages")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit(str(error))

"""Release promotion contracts; synthetic archives and GitHub responses, no network/publishing."""
from datetime import datetime, timezone
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import stat
import tarfile
import tempfile
import unittest
import zipfile
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("promotion", "dev/ci/promote.py")
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
COMMIT = "a" * 40
OTHER = "b" * 40
REPO = "owner/repo"
NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)


def run(number=1):
    return dict(id=number, head_sha=COMMIT, head_branch="main", event="push", status="completed",
                conclusion="success", path=".github/workflows/build.yml", head_repository={"full_name": REPO},
                html_url=f"https://github.com/{REPO}/actions/runs/{number}")


def jobs():
    return [dict(name=name, status="completed", conclusion="success") for name in p.JOBS]


def artifacts(number=1):
    return [dict(id=number * 10 + i, name=name, expired=False, size_in_bytes=100,
                 expires_at="2026-01-15T00:00:00Z", workflow_run=dict(id=number, head_sha=COMMIT))
            for i, name in enumerate([*("feedtorrent-" + t for t in p.TARGETS), "linux-web-static"])]


class Selection(unittest.TestCase):
    def select(self, runs=None, job_list=None, artifact_list=None):
        self.calls = []

        def get(url):
            self.calls.append(url)
            query = parse_qs(urlsplit(url).query)
            self.assertEqual(query["per_page"], ["100"])
            if url.startswith("/actions/workflows/"):
                self.assertEqual(query["head_sha"], [COMMIT])
                self.assertEqual(query["branch"], ["main"])
                self.assertEqual(query["event"], ["push"])
                return {"workflow_runs": [run()] if runs is None else runs}
            if "/jobs?" in url:
                self.assertEqual(query["filter"], ["latest"])
                return {"jobs": jobs() if job_list is None else job_list}
            return {"artifacts": artifacts() if artifact_list is None else artifact_list}

        return p.select_build(REPO, COMMIT, get, NOW)

    def test_exact_successful_build_selects_only_final_artifacts(self):
        self.assertTrue({"windows-build", "windows-native", "windows-ui", "windows-amd64"}.issubset(p.JOBS))
        result = self.select(artifact_list=artifacts() + [dict(name="candidate-linux-amd64"),
                                                        dict(name="candidate-windows-amd64")])
        self.assertEqual(result["run_id"], 1)
        self.assertEqual(result["artifact_ids"], [10, 11, 12, 13])
        self.assertEqual(result["web_artifact_id"], 14)
        candidates = artifacts()
        candidates[3]["name"] = "candidate-windows-amd64"
        with self.assertRaises(RuntimeError):
            self.select(artifact_list=candidates)

    def test_wrong_commit_repo_event_branch_workflow_and_non_success_are_ineligible(self):
        for change in [dict(head_sha=OTHER), dict(head_branch="feature"), dict(event="workflow_dispatch"),
                       dict(status="in_progress"), dict(conclusion="failure"), dict(path="other.yml"),
                       dict(head_repository={"full_name": "fork/repo"})]:
            with self.subTest(change=change), self.assertRaisesRegex(RuntimeError, "No complete successful"):
                self.select(runs=[dict(run(), **change)])
        with self.assertRaises(RuntimeError):
            self.select(runs=[])

    def test_missing_failed_or_skipped_required_job_is_not_validation(self):
        for changed in [*[ [job for job in jobs() if job["name"] != name] for name in p.JOBS], jobs() + [jobs()[0]]]:
            with self.assertRaises(RuntimeError):
                self.select(job_list=changed)
        for conclusion in ["failure", "skipped", "cancelled", None]:
            changed = jobs()
            changed[4]["conclusion"] = conclusion
            with self.subTest(conclusion=conclusion), self.assertRaises(RuntimeError):
                self.select(job_list=changed)

    def test_expired_missing_empty_duplicate_or_different_commit_artifacts_rejected(self):
        for change in [dict(expired=True), dict(size_in_bytes=0), dict(expires_at="2025-12-31T00:00:00Z"),
                       dict(workflow_run=dict(id=2, head_sha=COMMIT)), dict(workflow_run=dict(id=1, head_sha=OTHER))]:
            for index in range(len(artifacts())):
                changed = artifacts()
                changed[index].update(change)
                with self.subTest(change=change, index=index), self.assertRaises(RuntimeError):
                    self.select(artifact_list=changed)
        reused = artifacts()
        reused[3]["id"] = reused[2]["id"]
        for changed in [artifacts()[:-1], artifacts() + [artifacts()[0]], reused]:
            with self.assertRaises(RuntimeError):
                self.select(artifact_list=changed)

    def test_pagination_and_older_eligible_run(self):
        calls = []

        def get(url):
            calls.append(url)
            page = int(parse_qs(urlsplit(url).query)["page"][0])
            if "/workflows/" in url:
                return {"workflow_runs": [dict(run(i), conclusion="failure") for i in range(100)] if page == 1 else [run(2)]}
            if "/jobs?" in url:
                return {"jobs": jobs()}
            return {"artifacts": [dict(name="diagnostic")] * 100 if page == 1 else artifacts(2)}

        self.assertEqual(p.select_build(REPO, COMMIT, get, NOW)["artifact_ids"], [20, 21, 22, 23])
        self.assertEqual(sum("page=2" in url for url in calls), 2)


class Packages(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="feedtorrent-promotion-test-")
        self.root = Path(self.temp.name)
        self.packages = self.root / "packages"
        self.packages.mkdir()
        self.output = self.root / "dist"
        self.plan = dict(commit=COMMIT, tag="v1.2.3-rc47", version="1.2.3-rc47", run_id=1, run_url=run()["html_url"])
        for target in p.TARGETS:
            self.archive(target)

    def tearDown(self):
        self.temp.cleanup()

    def archive(self, target, info_changes=None, corrupt_binary=False, unsafe=None, mode=0o755):
        root = f"feedtorrent-{COMMIT[:12]}-{target}"
        path = self.packages / (root + p.suffix(target))
        binary = b"foreign executable: never run during promotion " + target.encode()
        if target == p.WINDOWS:
            binary = b"MZ" + bytes(58) + (64).to_bytes(4, "little") + b"PE\0\0\x64\x86" + bytes(18) + b"\x0b\x02" + binary
        info = dict(commit=COMMIT, version=self.plan["tag"], tag=None, dirty=False, target=target, license="GPL-3.0-only",
                    binary_sha256=p.sha(binary), source_sha256="c" * 64, tools={"rustc": "original"},
                    dependencies=["original base library"], native={"webtorrent": True})
        info.update(info_changes or {})
        files = {"feedtorrent": binary + (b"corrupt" if corrupt_binary else b""),
                 "BUILD-INFO.json": json.dumps(info).encode(), "THIRD_PARTY.json": b'{"license":"same"}',
                 "licenses/FEEDTORRENT-LICENSE": b"GPLv3", "licenses/FEEDTORRENT-BEP-LICENSE": b"MIT",
                 "licenses/MIT.txt": b"original license"}
        if target == p.WINDOWS:
            files["feedtorrent.exe"] = files.pop("feedtorrent")
            files["THIRD_PARTY.json"] = b'[{"name":"fixture","license":"MIT"}]'
            p.write_windows(path, root, files.items())
            Path(str(path) + ".sha256").write_text(f"{p.sha(path.read_bytes())}  {path.name}\n")
            return files
        with tarfile.open(path, "w:gz") as tar:
            directory = tarfile.TarInfo(root)
            directory.type = tarfile.DIRTYPE
            directory.mode = 0o755
            tar.addfile(directory)
            for name, data in files.items():
                entry = tarfile.TarInfo(root + "/" + name)
                entry.size = len(data)
                entry.mode = mode if name == "feedtorrent" else 0o644
                tar.addfile(entry, io.BytesIO(data))
            if unsafe:
                name, kind = unsafe
                entry = tarfile.TarInfo(name.replace("ROOT", root))
                entry.type = kind
                entry.linkname = "/tmp/outside"
                tar.addfile(entry)
        Path(str(path) + ".sha256").write_text(f"{p.sha(path.read_bytes())}  {path.name}\n")
        return files

    def promote(self):
        p.promote_packages(self.packages, self.output, self.plan)

    def test_promotes_all_targets_preserving_bytes_permissions_licenses_and_provenance(self):
        # BSD tar can include the regular-file type bits in the mode field.
        self.archive("openbsd-8.0-amd64", mode=0o100755)
        windows = self.archive(p.WINDOWS)
        before = {path.name: path.read_bytes() for path in self.packages.iterdir()}
        self.promote()
        self.assertEqual(len(list(self.output.iterdir())), 8)
        self.assertEqual({path.name: path.read_bytes() for path in self.packages.iterdir()}, before)
        for target in p.TARGETS:
            path = self.output / f"feedtorrent-{self.plan['tag']}-{target}{p.suffix(target)}"
            self.assertEqual(Path(str(path) + ".sha256").read_text(), f"{p.sha(path.read_bytes())}  {path.name}\n")
            if target == p.WINDOWS:
                with zipfile.ZipFile(path) as archive:
                    prefix = path.stem + "/"
                    self.assertEqual(set(archive.namelist()), {prefix + name for name in windows})
                    for name, data in windows.items():
                        if name != "BUILD-INFO.json":
                            self.assertEqual(archive.read(prefix + name), data)
                    info = json.loads(archive.read(prefix + "BUILD-INFO.json"))
                    self.assertEqual(info, dict(json.loads(windows["BUILD-INFO.json"]), tag=self.plan["tag"],
                                                promotion=dict(run_id=1, run_url=self.plan["run_url"])))
                continue
            with tarfile.open(path) as tar:
                root = path.name.removesuffix(".tar.gz")
                self.assertEqual(tar.extractfile(root + "/feedtorrent").read(), b"foreign executable: never run during promotion " + target.encode())
                self.assertEqual(stat.S_IMODE(tar.getmember(root + "/feedtorrent").mode), 0o755)
                self.assertEqual(tar.extractfile(root + "/licenses/FEEDTORRENT-LICENSE").read(), b"GPLv3")
                self.assertEqual(tar.extractfile(root + "/licenses/FEEDTORRENT-BEP-LICENSE").read(), b"MIT")
                self.assertEqual(tar.extractfile(root + "/licenses/MIT.txt").read(), b"original license")
                self.assertEqual(tar.extractfile(root + "/THIRD_PARTY.json").read(), b'{"license":"same"}')
                info = json.load(tar.extractfile(root + "/BUILD-INFO.json"))
                self.assertEqual(info["tag"], self.plan["tag"])
                self.assertEqual(info["commit"], COMMIT)
                self.assertEqual(info["tools"], {"rustc": "original"})
                self.assertEqual(info["promotion"]["run_id"], 1)

    def test_metadata_binary_and_mode_mismatch_leave_no_publishable_output(self):
        for change in [dict(commit=OTHER), dict(version="v9.9.9"), dict(target="wrong"), dict(dirty=True),
                       dict(license="MIT"), dict(tag="v1.2.3-rc47"), dict(source_sha256="d" * 64)]:
            for target in ("openbsd-8.0-amd64", p.WINDOWS):
                self.archive(target, info_changes=change)
                with self.subTest(target=target, change=change), self.assertRaises(RuntimeError):
                    self.promote()
                self.assertFalse(self.output.exists())
                self.archive(target)
        for options in [dict(corrupt_binary=True), dict(mode=0o644)]:
            self.archive("openbsd-8.0-amd64", **options)
            with self.assertRaises(RuntimeError):
                self.promote()
            self.assertFalse(self.output.exists())

    def test_traversal_links_duplicate_and_foreign_roots_rejected_without_extraction(self):
        for name, kind in [("ROOT/../escape", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE),
                           ("other/file", tarfile.REGTYPE), ("ROOT/link", tarfile.SYMTYPE),
                           ("ROOT/link", tarfile.LNKTYPE), ("ROOT/feedtorrent", tarfile.REGTYPE)]:
            self.archive("openbsd-8.0-amd64", unsafe=(name, kind))
            with self.subTest(name=name, kind=kind), self.assertRaises(RuntimeError):
                self.promote()
            self.assertFalse(self.output.exists())

    def test_windows_zip_rejects_reserved_aliased_duplicate_special_and_incomplete_entries(self):
        path = next(self.packages.glob("*.zip"))
        for name in ("licenses/../outside", "licenses/CON.txt", "licenses/sub\\file", "licenses/name.",
                     "licenses/lpt1", "licenses/offer:stream", "licenses/MIT.TXT", "licenses/MIT.txt/child",
                     "licenses/link", "licenses/reparse", "licenses/" + "a" * 256, "user/keys", "other.exe", "C:/file"):
            self.archive(p.WINDOWS)
            with zipfile.ZipFile(path, "a") as archive:
                entry = zipfile.ZipInfo()
                entry.filename = path.stem + "/" + name
                kind = stat.S_IFLNK if name == "licenses/link" else stat.S_IFREG
                entry.external_attr = (kind | 0o644) << 16
                if name == "licenses/reparse":
                    entry.external_attr |= 0x400
                archive.writestr(entry, b"invalid", compress_type=zipfile.ZIP_DEFLATED)
            Path(str(path) + ".sha256").write_text(f"{p.sha(path.read_bytes())}  {path.name}\n")
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                self.promote()
            self.assertFalse(self.output.exists())
        for name in ("feedtorrent.exe", *p.REQUIRED):
            files = self.archive(p.WINDOWS)
            del files[name]
            p.write_windows(path, path.stem, files.items())
            Path(str(path) + ".sha256").write_text(f"{p.sha(path.read_bytes())}  {path.name}\n")
            with self.subTest(missing=name), self.assertRaisesRegex(RuntimeError, "Missing package file"):
                self.promote()
            self.assertFalse(self.output.exists())
        self.archive(p.WINDOWS, corrupt_binary=True)
        with self.assertRaisesRegex(RuntimeError, "Executable hash"):
            self.promote()
        self.assertFalse(self.output.exists())
        files = self.archive(p.WINDOWS)
        files["feedtorrent.exe"] = files["feedtorrent.exe"].replace(b"\x64\x86", b"\x4c\x01")
        p.write_windows(path, path.stem, files.items())
        Path(str(path) + ".sha256").write_text(f"{p.sha(path.read_bytes())}  {path.name}\n")
        with self.assertRaisesRegex(RuntimeError, "x64 Windows executable"):
            self.promote()
        self.assertFalse(self.output.exists())

    def test_windows_zip_matches_local_headers_and_central_directory(self):
        path = next(self.packages.glob("*.zip"))
        for index in (6, 8, 14, 18, 22, 28, 30):
            self.archive(p.WINDOWS)
            data = bytearray(path.read_bytes())
            data[index] ^= 1
            path.write_bytes(data)
            Path(str(path) + ".sha256").write_text(f"{p.sha(data)}  {path.name}\n")
            with self.subTest(offset=index), self.assertRaisesRegex(RuntimeError, "Inconsistent ZIP header"):
                self.promote()
            self.assertFalse(self.output.exists())

    def test_windows_candidate_matches_native_and_ui_manifest_without_execution(self):
        files = self.archive(p.WINDOWS)
        root = next(self.packages.glob("*.zip")).stem
        stage = self.root / root
        for name, data in files.items():
            dest = stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
        self.output.mkdir()
        package = self.output / (root + ".zip")
        with patch.object(sys, "argv", ["promote.py", "pack-windows", str(stage), str(package)]):
            p.main()
        Path(str(package) + ".sha256").write_text(f"{p.sha(package.read_bytes())}  {package.name}\n")
        with zipfile.ZipFile(package) as archive:
            for member in archive.infolist():
                self.assertEqual(member.compress_type, zipfile.ZIP_DEFLATED)
                self.assertFalse(member.is_dir() or member.flag_bits or member.extra)
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            Path("Cargo.toml").write_text('[workspace.package]\nversion = "1.2.3-rc47"\n')
            manifest = dict(json.loads(files["BUILD-INFO.json"]), format=2)
            Path(".runtime/ci").mkdir(parents=True)
            prebuilt = Path(".runtime/ci/prebuilt.json")
            prebuilt.write_text(json.dumps(manifest))
            exe = Path("target/release/feedtorrent.exe")
            exe.parent.mkdir(parents=True)
            exe.write_bytes(files["feedtorrent.exe"])
            with patch.object(sys, "argv", ["promote.py", "verify-windows"]), \
                    patch.object(p.subprocess, "check_output", return_value=COMMIT + "\n"):
                p.main()
                for key in ("format", "version", "target", "commit", "binary_sha256", "source_sha256", "dirty"):
                    prebuilt.write_text(json.dumps(dict(manifest, **{key: "wrong"})))
                    with self.subTest(field=key), self.assertRaisesRegex(RuntimeError, "tested inputs"):
                        p.main()
                prebuilt.write_text(json.dumps(manifest))
                exe.write_bytes(b"untested")
                with self.assertRaisesRegex(RuntimeError, "tested inputs"):
                    p.main()
        finally:
            os.chdir(previous)

    def test_select_cli_records_exact_download_ids_and_packages_cli_uses_that_plan(self):
        class Response(io.BytesIO):
            pass

        class Opener:
            def open(inner, request, timeout):
                self.assertEqual(timeout, 30)
                self.assertEqual(request.get_header("Authorization"), "Bearer fixture-token")
                if "/workflows/" in request.full_url:
                    value = {"workflow_runs": [run()]}
                elif "/jobs?" in request.full_url:
                    value = {"jobs": jobs()}
                else:
                    value = {"artifacts": artifacts()}
                return Response(json.dumps(value).encode())

        (self.root / "Cargo.toml").write_text('[workspace.package]\nversion = "1.2.3-rc47"\n')
        output = self.root / "github-output"
        output.write_text("existing-output=keep\n")
        real_select = p.select_build
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            with patch.dict(os.environ, GH_REPO=REPO, GH_TOKEN="fixture-token", RELEASE_TAG=self.plan["tag"],
                            GITHUB_OUTPUT=str(output)), patch.object(sys, "argv", ["promote.py", "select"]), \
                    patch.object(p.subprocess, "check_output", return_value=COMMIT + "\n"), \
                    patch.object(p, "build_opener", return_value=Opener()), \
                    patch.object(p, "select_build", side_effect=lambda repo, commit, get: real_select(repo, commit, get, NOW)):
                p.main()
            self.assertEqual(output.read_text(), "existing-output=keep\nrun-id=1\nartifact-ids=10,11,12,13\nweb-artifact-id=14\n")
            with patch.object(sys, "argv", ["promote.py", "packages"]):
                p.main()
            self.assertEqual(len(list(self.output.iterdir())), 8)
            web = Path(".runtime/web")
            for name in p.WEB_REQUIRED:
                file = web / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(b"\0asm" if name.endswith(".wasm") else name.encode())
            (web / "browser-build.json").write_text(json.dumps(dict(commit=COMMIT, version=self.plan["version"],
                                                                    dirty=False, license="GPL-3.0-only")))
            with patch.object(sys, "argv", ["promote.py", "web"]):
                p.main()
            self.assertEqual(len(list(self.output.glob("*.tar.gz"))), 4)
            self.assertEqual(len(list(self.output.glob("*.zip"))), 1)
            self.assertEqual(len(list(self.output.glob("*.sha256"))), 5)
        finally:
            os.chdir(previous)

    def test_select_cli_rejects_a_different_version_before_contacting_github(self):
        (self.root / "Cargo.toml").write_text('[workspace.package]\nversion = "9.9.9"\n')
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            with patch.dict(os.environ, GH_REPO=REPO, RELEASE_TAG=self.plan["tag"]), \
                    patch.object(sys, "argv", ["promote.py", "select"]), \
                    patch.object(p.subprocess, "check_output", return_value=COMMIT + "\n"), \
                    patch.object(p, "build_opener") as opener, self.assertRaisesRegex(RuntimeError, "workspace version"):
                p.main()
            opener.assert_not_called()
            self.assertFalse((self.root / ".runtime/promotion.json").exists())
        finally:
            os.chdir(previous)

    def test_tag_checksum_incomplete_and_extra_payloads_rejected(self):
        self.plan["tag"] = "v8.8.8"
        with self.assertRaises(RuntimeError):
            self.promote()
        self.plan["tag"] = "v1.2.3-rc47"
        extra = self.packages / "extra"
        extra.write_text("unexpected")
        with self.assertRaises(RuntimeError):
            self.promote()
        extra.unlink()
        checksum = next(self.packages.glob("*.sha256"))
        checksum.write_text("0" * 64 + "  wrong-name\n")
        with self.assertRaises(RuntimeError):
            self.promote()
        checksum.unlink()
        with self.assertRaises(RuntimeError):
            self.promote()
        self.assertFalse(self.output.exists())


class Web(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="feedtorrent-web-promotion-")
        self.root = Path(self.temp.name)
        self.web, self.output = self.root / "web", self.root / "dist"
        self.web.mkdir()
        self.plan = dict(commit=COMMIT, version="1.2.3-rc47", tag="v1.2.3-rc47")
        self.files = {name: (b"\0asm\1\0\0\0" if name.endswith('.wasm') else name.encode())
                      for name in p.WEB_REQUIRED}
        self.files["browser-build.json"] = json.dumps(dict(commit=COMMIT, version=self.plan["version"],
                                                         dirty=False, license="GPL-3.0-only", inputs={})).encode()
        self.files["images/example.bin"] = bytes(range(256))
        for name, data in self.files.items():
            path = self.web / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    def tearDown(self):
        self.temp.cleanup()

    def package(self):
        p.promote_web(self.web, self.output, self.plan)
        return self.output / f"feedtorrent-{self.plan['tag']}-web.tar.gz"

    def test_flat_package_and_standalone_pages_recovery_preserve_every_tested_byte(self):
        package = self.package()
        self.assertEqual(package.with_name(package.name + '.sha256').read_text(),
                         f"{p.sha(package.read_bytes())}  {package.name}\n")
        with tarfile.open(package) as archive:
            self.assertEqual({m.name: archive.extractfile(m).read() for m in archive}, self.files)
        site = self.root / "site"
        p.prepare_pages(package, site, COMMIT, self.plan["version"])
        self.assertEqual({x.relative_to(site).as_posix(): x.read_bytes() for x in site.rglob('*') if x.is_file()},
                         self.files)
        self.assertEqual((self.web / 'browser-build.json').read_bytes(), self.files['browser-build.json'])

    def test_wrong_commit_version_dirty_missing_wasm_and_links_never_create_a_package(self):
        info = json.loads(self.files['browser-build.json'])
        for change in [dict(commit=OTHER), dict(version='9.9.9'), dict(dirty=True), dict(license='MIT')]:
            (self.web / 'browser-build.json').write_text(json.dumps(dict(info, **change)))
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                self.package()
            self.assertFalse(self.output.exists())
        (self.web / 'browser-build.json').write_bytes(self.files['browser-build.json'])
        wasm = self.web / 'browser/feedtorrent.wasm'
        wasm.unlink()
        with self.assertRaises(RuntimeError):
            self.package()
        wasm.write_bytes(b'wrong format')
        with self.assertRaises(RuntimeError):
            self.package()
        wasm.write_bytes(self.files['browser/feedtorrent.wasm'])
        (self.web / 'linked').symlink_to(self.root)
        with self.assertRaises(RuntimeError):
            self.package()
        self.assertFalse(self.output.exists())

    def test_checksum_identity_and_existing_destination_protect_the_previous_site(self):
        package = self.package()
        site = self.root / 'site'
        for commit, version in [(OTHER, self.plan['version']), (COMMIT, '9.9.9')]:
            with self.assertRaises(RuntimeError):
                p.prepare_pages(package, site, commit, version)
            self.assertFalse(site.exists())
        checksum = package.with_name(package.name + '.sha256')
        original = checksum.read_bytes()
        checksum.write_text('0' * 64 + '  ' + package.name + '\n')
        with self.assertRaises(RuntimeError):
            p.prepare_pages(package, site, COMMIT, self.plan['version'])
        checksum.unlink()
        with self.assertRaises(FileNotFoundError):
            p.prepare_pages(package, site, COMMIT, self.plan['version'])
        checksum.write_bytes(original)
        site.mkdir()
        (site / 'keep').write_bytes(b'previous site')
        with self.assertRaises(RuntimeError):
            p.prepare_pages(package, site, COMMIT, self.plan['version'])
        self.assertEqual((site / 'keep').read_bytes(), b'previous site')

    def test_archive_traversal_links_and_duplicate_members_are_not_extracted(self):
        for name, kind in [('../escape', tarfile.REGTYPE), ('/absolute', tarfile.REGTYPE),
                           ('browser/link', tarfile.SYMTYPE), ('browser/link', tarfile.LNKTYPE),
                           ('index.html', tarfile.REGTYPE)]:
            self.output.mkdir(exist_ok=True)
            package = self.output / f"feedtorrent-{self.plan['tag']}-web.tar.gz"
            with tarfile.open(package, 'w:gz') as archive:
                for path, data in self.files.items():
                    member = tarfile.TarInfo(path)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
                member = tarfile.TarInfo(name)
                member.type, member.linkname = kind, '/outside'
                archive.addfile(member)
            package.with_name(package.name + '.sha256').write_text(f"{p.sha(package.read_bytes())}  {package.name}\n")
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                p.prepare_pages(package, self.root / 'site', COMMIT, self.plan['version'])
            self.assertFalse((self.root / 'site').exists())
            self.assertFalse((self.root / 'escape').exists())

    def test_web_and_pages_cli_use_the_selected_plan_and_tag_without_native_republication(self):
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            Path('.runtime').mkdir()
            self.web.rename('.runtime/web')
            Path('.runtime/promotion.json').write_text(json.dumps(self.plan))
            Path('Cargo.toml').write_text('[workspace.package]\nversion = "1.2.3-rc47"\n')
            with patch.object(sys, 'argv', ['promote.py', 'web']):
                p.main()
            self.output.rename('release')
            with patch.dict(os.environ, RELEASE_TAG=self.plan['tag']), \
                    patch.object(p.subprocess, 'check_output', return_value=COMMIT+'\n'), \
                    patch.object(sys, 'argv', ['promote.py', 'pages']):
                p.main()
            self.assertEqual(Path('.runtime/pages/index.html').read_bytes(), self.files['index.html'])
        finally:
            os.chdir(previous)


if __name__ == "__main__":
    unittest.main()

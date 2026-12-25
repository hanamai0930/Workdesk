"""Build the Windows installer from the verified standalone release tree and selector."""
from __future__ import annotations

import argparse
from hashlib import file_digest
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

REPO = Path(__file__).resolve().parents[2]
VERSION = "2.1.4"
NAME = f"Workdesk-Setup-{VERSION}-x64.exe"
WEBVIEW = "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"
WEBVIEW_HASH = "47bc51387aff95c1275ce38cfbbb5fbab99b43b33214049877bbcdbcc7a970d5"
COMPILER_HASH = "e0f9f1dc32032650c6629f6dee41eb6d20ba140e4e3c07c25d8a24f9ba781644"
NOTICE = re.compile(r"^(?:licen[sc]e|copying|notice|copyright|authors|patents)(?:[-._ ]|$)", re.I)


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def notices(previous, frontend_lock, modcache, go, destination, inventory_file=None, ui_dist=None):
    lock = REPO / "workdesk-ui/pnpm-lock.yaml"
    if inventory_file:
        from collect_materials import collect_frontend
        inventory = json.loads(inventory_file.read_text("utf-8"))
        files = {f.relative_to(ui_dist).as_posix(): digest(f) for f in ui_dist.rglob("*") if f.is_file()}
        if inventory["lock"] != digest(lock) or inventory["files"] != files:
            raise ValueError("Frontend notice inventory does not match the shipped UI or lockfile.")
        collect_frontend(lock.parent, destination / "前端许可", previous / "前端许可", inventory["modules"])
    elif digest(frontend_lock) != digest(lock):
        # Stage 7 imports the same JSZip release previously shipped through PptxGenJS.
        # Keep the graph and every other direct selection pinned to the audited input.
        import yaml
        old = yaml.safe_load(frontend_lock.read_bytes())
        current = yaml.safe_load(lock.read_bytes())
        direct = current["importers"]["."]["dependencies"]
        notice = previous / "前端许可/jszip@3.10.2"
        if (direct.pop("jszip", None) != {"specifier": "3.10.2", "version": "3.10.2"}
                or current != old or not notice.is_dir() or not any(notice.iterdir())):
            raise ValueError("Refresh frontend license inventory for the new lock.")
    if not inventory_file:
        shutil.copytree(previous / "前端许可", destination / "前端许可")
    shutil.copytree(previous / "Poppler", destination / "Poppler")
    basics = destination / "基础组件许可"
    basics.mkdir()
    for name in ("Python-3.12.7-LICENSE.txt", "Inno-Setup-7.1.1-LICENSE.txt",
                 "WebView2-SDK-1.0.4258.31-LICENSE.txt", "DeepSeek-Tokenizer-LICENSE.txt",
                 "tokenizers-0.22.2-LICENSE.txt", "shadcn-ui-LICENSE.md"):
        shutil.copy2(previous / "基础组件许可" / name, basics / name)
    shutil.copy2(REPO / "LICENSE", destination / "Workdesk-LICENSE.txt")
    shutil.copy2(REPO / "THIRD_PARTY_NOTICES.md", destination)
    shutil.copy2(go / "LICENSE", basics / "Go-LICENSE.txt")
    libs = re.findall(r"^\s*([\w./-]+)\s+(v[\w.+-]+)(?:\s+//.*)?$", (REPO / "core/go.mod").read_text("utf-8"), re.M)
    for module, version in libs:
        name = module + "@" + version
        src = modcache / name
        # Some indirect modules are not downloaded for the Windows build.
        # Only accept an archived notice with the exact same module and version.
        if not src.is_dir():
            src = previous / "Go" / name.replace("/", "+")
        files = [f for f in src.iterdir() if f.is_file() and NOTICE.match(f.name)]
        if not files:
            raise ValueError("Missing Go module notice: " + name)
        target = destination / "Go" / name.replace("/", "+")
        target.mkdir(parents=True)
        for f in files:
            shutil.copy2(f, target / f.name)


def checked_program(path, version=VERSION):
    for rel in ("Workdesk.exe", "release.json", "tools/release_upgrade.py", "tools/partner_command.py", "tools/release_relocate.py", "tools/release_reset.py",
                "runtime/python/python.exe", "runtime/python/pythonw.exe", "workdesk-ui/dist/index.html"):
        if not (path / rel).is_file():
            raise ValueError("Missing program input: " + rel)
    marker = json.loads((path / "release.json").read_text(encoding="utf-8-sig"))
    if marker.get("version") != version:
        raise ValueError("Wrong program version")
    for f in path.rglob("*"):
        if f.is_symlink() or f.is_junction():
            raise ValueError("Staging link: " + str(f))
        rel = f.relative_to(path)
        if (f.name in {"tasks.sqlite3", ".git", ".maintenance", ".env", "instance.json"} or
                f.suffix.lower() in {".wdpa", ".wdpartner"} or
                rel.parts[:1] in {("user",), ("components",), ("cache",), ("recovery",)}):
            raise ValueError("Unexpected mutable state in staged program: " + str(rel))


def build(args):
    root, deps = args.root.resolve(), args.dependency_root.resolve()
    compiler = deps / "InnoSetup/ISCC.exe"
    if digest(compiler) != COMPILER_HASH or digest(deps / WEBVIEW) != WEBVIEW_HASH:
        raise ValueError("Compiler or offline WebView2 bootstrap differs from verified inputs.")
    program, selector = root / "program", root / "selector/Workdesk-Partners.exe"
    checked_program(program, args.version)
    catalog = json.loads((root / "partners/catalog.json").read_text(encoding="utf-8-sig"))
    if len(catalog["partners"]) != 8 or any(not p["file"].endswith(".wdpa") for p in catalog["partners"]):
        raise ValueError("Eight current .wdpa partners required.")
    from build_partner_preview_packs import RELEASES
    if tuple(p["release_id"] for p in catalog["partners"]) != RELEASES:
        raise ValueError("Unexpected release identity or ordering in partner catalog.")
    pins = (REPO / "core/internal/components/bundle_pins.go").read_text("utf-8")
    for p in catalog["partners"]:
        if (p["file"] != "Workdesk-Partner-" + p["release_id"] + ".wdpa" or
                not p["release_id"].startswith(p["id"] + "-" + p["version"] + "-windows-amd64-")):
            raise ValueError("Partner name or version mismatch: " + p["file"])
        path = root / "partners" / p["file"]
        fields = ", ".join(json.dumps(p[k]) for k in ("version", "release_id", "sha256", "bytes", "component_bytes"))
        if (not re.search(re.escape(json.dumps(p["id"])) + r":\s*\{" + re.escape(fields) + r"\}", pins)
                or path.stat().st_size != p["bytes"] or digest(path) != p["sha256"]):
            raise ValueError("Offline package does not match the core pin: " + p["file"])
    filename = f"Workdesk-Setup-{args.version}-x64.exe"
    tmpdir = root / "setup-build"
    tmpdir.mkdir(exist_ok=True)
    # Publish only a successfully compiled EXE; the previous candidate stays usable during a build.
    with tempfile.TemporaryDirectory(dir=tmpdir, prefix="iscc-") as tmp:
        temp = Path(tmp)
        license_dir, tools_dir = temp / "notices", temp / "tools"
        license_dir.mkdir()
        tools_dir.mkdir()
        licenses = args.license_inputs or args.previous_inputs / "stage/第三方许可与源码"
        frontend_lock = args.frontend_lock or args.previous_inputs / "ui/pnpm-lock.yaml"
        notices(licenses.resolve(), frontend_lock.resolve(), args.go_cache.resolve(), args.go_home.resolve(), license_dir,
                args.frontend_inventory, program / "workdesk-ui/dist")
        shutil.copy2(selector, tools_dir / selector.name)
        defs = {"DisplayVersion": args.version, "FileVersion": args.file_version, "ProgramRoot": program, "ToolsRoot": tools_dir, "NoticesRoot": license_dir,
                "OutputRoot": temp, "DependencyRoot": deps}
        command = [str(compiler), *[f"/D{k}={v}" for k, v in defs.items()], str(REPO / "tools/windows-installer/Workdesk12.iss")]
        log = root / "iscc.log"
        with log.open("wb") as stream:
            subprocess.run(command, stdout=stream, stderr=subprocess.STDOUT, check=True)
        artifact = root / filename
        (temp / filename).replace(artifact)
    record = {"version": args.version, "name": filename, "sha256": digest(artifact), "bytes": artifact.stat().st_size,
              "selector_sha256": digest(selector), "catalog_sha256": digest(root / "partners/catalog.json"),
              "webview_sha256": WEBVIEW_HASH, "compiler_sha256": COMPILER_HASH}
    (root / "setup-build.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(record))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("root", "dependency-root", "go-cache", "go-home"):
        parser.add_argument("--" + key, required=True, type=Path)
    parser.add_argument("--previous-inputs", type=Path)
    parser.add_argument("--license-inputs", type=Path)
    parser.add_argument("--frontend-lock", type=Path)
    parser.add_argument("--frontend-inventory", type=Path, help="Verified output of build-release-ui.mjs")
    parser.add_argument("--version", default=VERSION)
    parser.add_argument("--file-version", default="2.1.4.0")
    args = parser.parse_args()
    if not args.previous_inputs and not (args.license_inputs and args.frontend_lock):
        parser.error("supply --license-inputs and --frontend-lock or --previous-inputs")
    build(args)

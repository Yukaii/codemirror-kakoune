"""Stage notices and corresponding source beside the two Vite WASM apps (Python 3.11+)."""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
PACKAGE = ROOT / "packages/kakoune-wasm"
CACHE = ROOT / "node_modules/.cache/wasm-sources"
VM = Path("node_modules/unkernel")
PINS = json.loads((HERE / "unkernel-sources.json").read_text())
NOTICES = "THIRD-PARTY-NOTICES.md"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch(item):
    name, pin = item
    path = CACHE / name
    if path.exists() and digest(path) == pin["sha256"]:
        return
    with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
        download = Path(tmp) / name
        mirrors = pin.get("mirrors", [])
        for url in [pin["url"], *mirrors]:
            print(f"Fetching {name} from {url}", flush=True)
            try:
                subprocess.run([
                    "curl", "-fsSL", "--retry", "1" if mirrors else "3",
                    "--connect-timeout", "15", "--max-time", "600",
                    "--speed-limit", "1024", "--speed-time", "30", url, "-o", download,
                ], check=True)
            except subprocess.CalledProcessError as error:
                print(f"Download failed for {url} (curl {error.returncode})", flush=True)
                continue
            if digest(download) != pin["sha256"]:
                raise ValueError(f"Unexpected SHA-256 for {name} from {url}. Review the source pin.")
            download.replace(path)
            return
        raise RuntimeError(f"All download locations failed for {name}")


def crate_pins(archive):
    import tomllib

    # Use the lockfile inside the hash-verified upstream source, including
    # its transitive dependencies. Never run scripts from the downloads.
    with tarfile.open(archive) as tar:
        lock = next(m for m in tar if m.name.endswith("/vk/naga/Cargo.lock"))
        packages = tomllib.load(tar.extractfile(lock))["package"]
    for package in packages:
        name = package["name"]
        if name == "kwvk-naga":
            continue
        filename = f'{name}-{package["version"]}.crate'
        yield filename, {"sha256": package["checksum"],
                         "url": f"https://static.crates.io/crates/{name}/{filename}"}


def sources():
    pins = PINS["sources"].copy()
    CACHE.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(fetch, pins.items()))
        crates = dict(crate_pins(CACHE / "unkernel.tar.gz"))
        list(pool.map(fetch, crates.items()))
    pins.update(crates)
    return pins


def write_sources(out, pins):
    # The inputs are compressed already. Omit local usernames and timestamps
    # so the same release produces the same download on every host.
    checksums = out / "SHA256SUMS"
    checksums.write_text("".join(f'{pin["sha256"]}  {name}\n' for name, pin in pins.items()))
    files = [checksums, HERE / "unkernel-sources.json", *(CACHE / name for name in pins)]
    with tarfile.open(out / "sources.tar", "w") as tar:
        for path in files:
            member = tarfile.TarInfo(path.name)
            member.size = path.stat().st_size
            with path.open("rb") as f:
                tar.addfile(member, f)


def dependency_licenses(pins):
    # Preserve upstream texts, including notices for Rust crates that
    # the VM's top-level THIRD-PARTY.md lists only by name.
    for name in pins:
        if name.startswith(("linux-", "aports.", "unkernel.")):
            continue
        with tarfile.open(CACHE / name) as tar:
            for member in tar:
                path = member.name.partition("/")[2]
                if member.isfile() and re.fullmatch(
                    r"(LICENSES/)?(LICENSE|COPYING|COPYRIGHT)([-.].*)?|LICENSES/.*\.txt", path, re.I
                ):
                    yield f"\n--- {member.name} ---\n\n"
                    yield tar.extractfile(member).read().decode("utf-8")


def check_kakoune(binary):
    if (b"rc/filetype/javascript.kak" not in binary
            or b"raku.kak" in binary or b"raku.nanorc" in binary):
        raise ValueError("Missing embedded Kakoune runtime or unexpected Raku script")


def check_package():
    # Inspect the actual pnpm tarball so a change to the files allowlist
    # cannot silently omit notices even if the working tree looks correct.
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["pnpm", "pack", "--pack-destination", tmp], cwd=PACKAGE, check=True)
        with tarfile.open(next(Path(tmp).glob("*.tgz"))) as tar:
            for name in ("LICENSE", NOTICES):
                text = tar.extractfile(f"package/{name}").read()
                if not text or text != (PACKAGE / name).read_bytes():
                    raise ValueError(f"Incorrect {name} in npm package")
            for marker in (b"unlicense.org", b"Emscripten authors", b"Rich Felker", b"LLVM Exceptions"):
                if marker not in tar.extractfile(f"package/{NOTICES}").read():
                    raise ValueError(f"Missing notice for {marker!r}")
            for variant in ("wasm", "wasm-shell"):
                check_kakoune(tar.extractfile(f"package/dist/{variant}/kak.wasm").read())
                if b"The Emscripten Authors" not in tar.extractfile(f"package/dist/{variant}/kak.mjs").read():
                    raise ValueError(f"Missing Emscripten attribution for {variant}")
            if sum(name.endswith(".wasm") for name in tar.getnames()) != 2:
                raise ValueError("Unexpected WASM in the package. Check the bundled licenses.")


def check_binaries(assets):
    for filename, sha in PINS["binaries"].items():
        file = Path(filename)
        matches = list(assets.glob(f"{file.stem}-*{file.suffix}"))
        if len(matches) != 1 or digest(matches[0]) != sha:
            raise ValueError(f"Review the corresponding source for {filename}")


def check_assets(assets):
    # For a build deployed beside the playground (playground-cm5 under cm5/):
    # it links to the playground's licenses/, so its VM binaries must be the
    # exact ones that sources.tar there corresponds to.
    if json.loads((VM / "package.json").read_text())["version"] != PINS["version"]:
        raise ValueError("Update scripts/unkernel-sources.json for the installed unkernel version")
    check_binaries(assets)
    for engine in assets.glob("kak-*.wasm"):
        check_kakoune(engine.read_bytes())
    print(f"Verified the unkernel {PINS['version']} binaries in {assets}")


def check_site(out, pins):
    assets = out.parent / "assets"
    check_binaries(assets)
    engines = list(assets.glob("kak-*.wasm"))
    if len(engines) != 2:
        raise ValueError("Expected two Kakoune engines")
    for engine in engines:
        check_kakoune(engine.read_bytes())

    page = out.parent / ("wasm/index.html" if Path.cwd().name == "playground" else "index.html")
    if not any((page.parent / url).resolve() == (out / "index.html").resolve()
               for url in re.findall(r'href="([^"]*licenses/index\.html)"', page.read_text())):
        raise ValueError(f"Missing licenses link on {page}")
    links = set(re.findall(r'href="([^"]+)"', (out / "index.html").read_text()))
    expected = {"MIT.txt", NOTICES, "GPL-2.0.txt", "SDK-MIT.txt", "unkernel.md",
                "bundled.md", "libraries.txt", "SHA256SUMS", "sources.tar"}
    with tarfile.open(out / "sources.tar") as tar:
        for name, pin in pins.items():
            with tar.extractfile(name) as f:
                if hashlib.file_digest(f, "sha256").hexdigest() != pin["sha256"]:
                    raise ValueError(f"Invalid source archive: {name}")
    if expected - links or any(not (out / url).stat().st_size for url in links):
        raise ValueError(f"Missing license or source download in {out}")
    print(f"Verified {len(pins)} source archives and notices in {out}")


def stage(dev):
    if json.loads((VM / "package.json").read_text())["version"] != PINS["version"]:
        raise ValueError("Update scripts/unkernel-sources.json for the installed unkernel version")
    out = Path("public" if dev else "dist") / "licenses"
    out.mkdir(parents=True, exist_ok=True)
    for src, name in [(PACKAGE / "LICENSE", "MIT.txt"), (PACKAGE / NOTICES, NOTICES),
                      (VM / "LICENSE", "GPL-2.0.txt"), (VM / "LICENSE-MIT", "SDK-MIT.txt"),
                      (VM / "THIRD-PARTY.md", "unkernel.md")]:
        shutil.copyfile(src, out / name)

    if dev:
        links = '<a href="' + PINS["sources"]["unkernel.tar.gz"]["url"] + '">Upstream source (development server)</a>'
    else:
        pins = sources()
        write_sources(out, pins)
        with (out / "libraries.txt").open("w") as notices:
            notices.writelines(dependency_licenses(pins))
        size = (out / "sources.tar").stat().st_size / 1024**2
        links = f"""<p><a href="sources.tar" download>Download all sources (TAR, {size:.0f} MiB)</a>
· <a href="SHA256SUMS">File checksums</a></p>
<p><a href="bundled.md">JavaScript dependencies</a> ·
<a href="libraries.txt">Additional library notices</a></p>"""

    html = (HERE / "wasm-licenses.html").read_text()
    (out / "index.html").write_text(html.replace("@VERSION@", PINS["version"]).replace("@LINKS@", links))
    if not dev:
        check_site(out, pins)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dev", action="store_true", help="Prepare the local Vite server without downloads")
    mode.add_argument("--check-package", action="store_true", help="Pack and verify kakoune-wasm")
    mode.add_argument("--check-assets", type=Path, metavar="DIR",
                      help="Verify the VM binaries of a build that links to the playground's licenses/")
    args = parser.parse_args()
    if args.check_package:
        check_package()
    elif args.check_assets:
        check_assets(args.check_assets)
    else:
        stage(args.dev)

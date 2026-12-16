import argparse
import base64
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit


NUMBER = r"(?:0|[1-9][0-9]*)"
CORE = rf"{NUMBER}\.{NUMBER}\.{NUMBER}"
DEV = rf"{CORE}-dev\.{NUMBER}(?:\.{NUMBER})?"
WINDOWS_ASSET = re.compile(rf"EAR-Desktop-Setup-({DEV})-x64\.exe(?:\.blockmap|\.sha256)?")
MACOS_ASSET = re.compile(rf"EAR-Desktop-({DEV})-arm64(?:\.dmg(?:\.sha256)?|-mac\.zip(?:\.sha256)?)")
MACOS_MANIFEST = "build-manifest-darwin-arm64.json"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def digest(path, algorithm):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm)


def metadata_lines(path):
    require(path.stat().st_size <= 16 * 1024, f"Update metadata is too large: {path}")
    lines = path.read_bytes().decode("utf-8").replace("\r\n", "\n").split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines


def validate_metadata(path, version, installer, size, sha512):
    lines = metadata_lines(path)
    fields = {}
    i = 0
    while i < len(lines):
        field = re.fullmatch(r"(version|files|path|sha512|releaseDate):(?: (.+))?", lines[i])
        require(field is not None and field[1] not in fields, "Unexpected or duplicate update metadata field")
        key, value = field.groups()
        fields[key] = value
        i += 1
        if key == "files":
            require(value is None and lines[i:i + 3] == [
                f"  - url: {installer}",
                f"    sha512: {sha512}",
                f"    size: {size}",
            ], "Expected exactly one matching update file record")
            i += 3

    require(set(fields) == {"version", "files", "path", "sha512", "releaseDate"}, "Missing update metadata fields")
    require(fields["version"] == version, "Update metadata version differs")
    require(fields["path"] == installer, "Update metadata installer path differs")
    require(fields["sha512"] == sha512, "Update metadata SHA-512 differs")
    date = re.fullmatch(
        r"""(["']?)([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z)\1""",
        fields["releaseDate"] or "",
    )
    require(date is not None, "Invalid update releaseDate")
    try:
        datetime.fromisoformat(date[2])
    except ValueError:
        raise SystemExit("Invalid update releaseDate") from None


def validate_version(version, channel):
    require(isinstance(version, str), "Invalid manifest version")
    if channel == "dev":
        require(re.fullmatch(DEV, version), "Invalid dev release version")
        expected = os.environ.get("EXPECTED_BUILD_VERSION", "").strip()
        if expected:
            require(version == expected, "Manifest version differs from prepared workflow build version")
        else:
            run_number = re.escape(os.environ["GITHUB_RUN_NUMBER"])
            attempt = re.escape(os.environ["GITHUB_RUN_ATTEMPT"]) if "GITHUB_RUN_ATTEMPT" in os.environ else NUMBER
            require(re.fullmatch(rf"{CORE}-dev\.{run_number}\.{attempt}", version),
                    "Manifest version differs from the workflow run number or run attempt")
    else:
        tag = os.environ["GITHUB_REF_NAME"]
        require(re.fullmatch(rf"v{CORE}", tag) and version == tag[1:], "Manifest version differs from stable tag")


def expected_mac_bundle_versions(version):
    if "-dev." not in version:
        return version, version
    core, suffix = version.split("-dev.")
    parts = suffix.split(".")
    return core, (f"{parts[0]}.0" if len(parts) == 1 else f"{parts[0]}.{parts[1]}")


def regular_asset(path):
    require(not path.is_symlink() and path.is_file() and path.stat().st_size > 0, f"Missing or empty {path.name}")
    return path


def windows_assets(version):
    installer = f"EAR-Desktop-Setup-{version}-x64.exe"
    return (installer, installer + ".blockmap", installer + ".sha256")


def macos_assets(version):
    dmg, zip_name = f"EAR-Desktop-{version}-arm64.dmg", f"EAR-Desktop-{version}-arm64-mac.zip"
    return (dmg, dmg + ".sha256", zip_name, zip_name + ".sha256")


def validate_artifact(directory, channel):
    manifest = json.loads(regular_asset(directory / "build-manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    validate_version(version, channel)

    installer, blockmap, checksum = windows_assets(version)
    metadata = channel + ".yml"
    require(
        (manifest["platform"], manifest["arch"], manifest["installer"],
         manifest["channel"], manifest["updateMetadata"], manifest["blockmap"])
        == ("win32", "x64", installer, channel, metadata, blockmap),
        "Unexpected manifest platform, channel, or asset names",
    )
    present = {p.name for p in directory.iterdir()} - {"builder-debug.yml"}
    require(present == {installer, checksum, blockmap, metadata, "build-manifest.json"},
            "Unexpected Windows artifact inventory")
    for name in (installer, checksum, blockmap, metadata):
        regular_asset(directory / name)

    installer_path = directory / installer
    sha256 = digest(installer_path, "sha256").hexdigest()
    sha512 = base64.b64encode(digest(installer_path, "sha512").digest()).decode("ascii")
    hashes = manifest["hashes"]
    require(manifest["sha256"] == hashes["installerSha256"] == sha256, "Manifest installer SHA-256 differs")
    require(hashes["installerSha512"] == sha512, "Manifest installer SHA-512 differs")
    require((directory / checksum).read_bytes() == f"{sha256}  {installer}\n".encode(), "Installer checksum file differs")
    require(digest(directory / blockmap, "sha256").hexdigest() == hashes["blockmapSha256"], "Blockmap checksum differs")
    validate_metadata(directory / metadata, version, installer, installer_path.stat().st_size, sha512)

    commits = manifest["commits"]
    require(commits["desktop"] == os.environ["GITHUB_SHA"], "Manifest desktop commit differs from workflow commit")
    if channel == "latest":
        for component in ("earlink", "mcp"):
            require(manifest["components"][component] is True, f"Official installer must include {component}")
        origin = manifest["cloud"]["origin"]
        require(isinstance(origin, str) and origin.startswith("https://"), "Official installer requires an HTTPS API origin")
        for component in ("earBackend", "earlink"):
            commit = commits[component]
            require(isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}", commit), f"Invalid manifest commit: {component}")
    return manifest


def https_origin(origin):
    if not isinstance(origin, str) or re.search(r"[\s\\/?#]", origin.removeprefix("https://")):
        return False
    try:
        url = urlsplit(origin)
        return url.scheme == "https" and bool(url.hostname) and url.username is None and (url.port is None or url.port > 0)
    except ValueError:
        return False


def validate_macos_artifact(directory, channel):
    manifest = json.loads(regular_asset(directory / MACOS_MANIFEST).read_text(encoding="utf-8"))
    version = manifest["version"]
    validate_version(version, channel)
    dmg, dmg_checksum, zip_name, zip_checksum = macos_assets(version)
    require((manifest["platform"], manifest["arch"], manifest["channel"], manifest["dmg"], manifest["zip"])
            == ("darwin", "arm64", channel, dmg, zip_name), "Unexpected macOS manifest platform, channel, or asset names")
    short_version, bundle_version = expected_mac_bundle_versions(version)
    require(manifest.get("bundleShortVersion") == short_version, "Invalid macOS bundleShortVersion")
    require(manifest["bundleVersion"] == bundle_version, "Invalid macOS bundleVersion")
    require(manifest["signing"] in ("adhoc", "developer-id"), "Invalid macOS signing mode")
    require({p.name for p in directory.iterdir()} == {MACOS_MANIFEST, *macos_assets(version)},
            "Unexpected macOS artifact inventory")
    for name, checksum, key in ((dmg, dmg_checksum, "dmgSha256"), (zip_name, zip_checksum, "zipSha256")):
        checksum_bytes = regular_asset(directory / checksum).read_bytes()
        sha256 = digest(regular_asset(directory / name), "sha256").hexdigest()
        require(checksum_bytes == f"{sha256}  {name}\n".encode(), f"Archive checksum differs: {name}")
        require(manifest["hashes"][key] == sha256, f"Manifest archive SHA-256 differs: {name}")
    require(manifest["sha256"] == manifest["hashes"]["dmgSha256"], "Manifest DMG digest differs")

    commits, components, cloud = (manifest[key] for key in ("commits", "components", "cloud"))
    require(commits["desktop"] == os.environ["GITHUB_SHA"], "Manifest desktop commit differs from workflow commit")
    require(components["meetingProbe"] is True, "macOS package must include meetingProbe")
    for component in ("earlink", "mcp"):
        require(isinstance(components[component], bool), f"Invalid macOS component: {component}")
    for key in ("origin", "ingestOrigin"):
        require(cloud[key] is None or https_origin(cloud[key]), f"Invalid macOS cloud {key}")
    if channel == "latest":
        for component in ("earlink", "mcp"):
            require(components[component] is True, f"Official macOS package must include {component}")
        require(https_origin(cloud["origin"]), "Official macOS package requires an HTTPS API origin")
        for component in ("desktop", "earBackend", "earlink"):
            commit = commits[component]
            require(isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}", commit), f"Invalid manifest commit: {component}")
    return manifest


def version_tuple(version):
    core, run = version.split("-dev.")
    major, minor, patch = map(int, core.split("."))
    parts = list(map(int, run.split(".")))
    attempt_rank = (0, 0) if len(parts) == 1 else (1, parts[1])
    return (major, minor, patch, parts[0], *attempt_rank)


def versioned_sets(asset_names, pattern):
    groups = {}
    for name in asset_names:
        match = pattern.fullmatch(name)
        if match:
            groups.setdefault(match[1], set()).add(name)
    return groups


def complete_versions(groups, asset_names_for_version):
    return sorted((version for version, names in groups.items() if set(asset_names_for_version(version)) <= names),
                  key=version_tuple, reverse=True)


def prune_candidates(asset_names, current_version, pattern, asset_names_for_version):
    groups = versioned_sets(asset_names, pattern)
    others = [version for version in complete_versions(groups, asset_names_for_version) if version != current_version]
    keep = {current_version, *others[:2]}
    return sorted(name for version, names in groups.items() if version not in keep for name in names)


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True).strip()


def lookup_release(repo):
    result = subprocess.run(
        ["gh", "api", "--include", f"repos/{repo}/releases/tags/dev-latest"],
        capture_output=True, text=True,
    )
    parts = re.split(r"\r?\n\r?\n", result.stdout, maxsplit=1)
    headers = parts[0] if parts else ""
    body = parts[1] if len(parts) > 1 else ""
    status = re.match(r"HTTP/\S+ ([0-9]{3})(?:\s|$)", headers)
    if status and status[1] == "404":
        return None
    require(result.returncode == 0 and status and status[1] == "200",
            f"Unexpected dev-latest lookup result: {result.stderr.strip()}")
    return json.loads(body)


def release_assets(repo, release_id):
    pages = json.loads(gh(
        "api", "--paginate", "--slurp",
        f"repos/{repo}/releases/{release_id}/assets?per_page=100",
    ))
    return [asset for page in pages for asset in page]


def publish_dev(directory, macos_directory=None):
    repo = os.environ["GITHUB_REPOSITORY"]
    commit = os.environ["GITHUB_SHA"]
    manifest = validate_artifact(directory, "dev")
    version = manifest["version"]
    if macos_directory is not None:
        macos = validate_macos_artifact(macos_directory, "dev")
        require(
            (macos["version"], macos["commits"]["desktop"], macos["commits"]["earBackend"])
            == (version, manifest["commits"]["desktop"], manifest["commits"]["earBackend"]),
            "Windows and macOS manifests disagree on version, desktop commit, or backend commit",
        )
    platforms = "Windows x64 + macOS arm64" if macos_directory is not None else "Windows x64"
    candidate = version_tuple(version)
    tag = "dev-latest"

    def branch_is_current():
        return gh("api", f"repos/{repo}/git/ref/heads/dev", "--jq", ".object.sha") == commit

    if not branch_is_current():
        print("Skipping rolling release: this commit is no longer the dev branch tip.")
        return

    release = lookup_release(repo)
    if release is None:
        gh("release", "create", tag, "--repo", repo, "--prerelease", "--latest=false",
           "--target", commit, "--title", "EAR Desktop Dev Rolling Build",
           "--notes", f"Rolling {platforms} builds from the dev branch.")
        release = lookup_release(repo)
    require(release and release["prerelease"] and not release["draft"], "dev-latest must be a published prerelease")

    assets = {asset["name"]: asset for asset in release_assets(repo, release["id"])}
    versions = complete_versions(versioned_sets(assets, WINDOWS_ASSET), windows_assets)
    versions += complete_versions(versioned_sets(assets, MACOS_ASSET), macos_assets)

    def download(name, destination):
        gh("release", "download", tag, "--repo", repo, "--pattern", name, "--output", str(destination), "--clobber")

    with TemporaryDirectory(prefix="ear-dev-release-") as temp:
        temp = Path(temp)
        if "dev.yml" in assets:
            remote_metadata = temp / "dev.yml"
            download("dev.yml", remote_metadata)
            published_versions = [
                line.removeprefix("version: ")
                for line in metadata_lines(remote_metadata) if line.startswith("version: ")
            ]
            require(len(published_versions) == 1 and re.fullmatch(DEV, published_versions[0]), "Invalid published dev.yml version")
            versions += published_versions
        if versions:
            floor = max(versions, key=version_tuple)
            if version_tuple(floor) > candidate:
                print(f"Skipping rolling release: {floor} is newer than {version}.")
                return

        versioned = [directory / name for name in windows_assets(version)]
        if macos_directory is not None:
            versioned.extend(macos_directory / name for name in macos_assets(version))
        missing = []
        for local in versioned:
            name = local.name
            if name not in assets:
                missing.append(str(local))
                continue
            expected = "sha256:" + digest(local, "sha256").hexdigest()
            remote_digest = assets[name].get("digest")
            if not remote_digest:
                download(name, temp / ("existing-" + name))
                remote_digest = "sha256:" + digest(temp / ("existing-" + name), "sha256").hexdigest()
            require(remote_digest == expected, f"Refusing to replace immutable release asset: {name}")

    if not branch_is_current():
        print("Skipping rolling release: dev advanced during release validation.")
        return
    if missing:
        gh("release", "upload", tag, *missing, "--repo", repo)
    if not branch_is_current():
        print("Skipping feed update: dev advanced during asset upload.")
        return

    gh("release", "upload", tag, str(directory / "build-manifest.json"), "--repo", repo, "--clobber")
    if macos_directory is not None:
        gh("release", "upload", tag, str(macos_directory / MACOS_MANIFEST), "--repo", repo, "--clobber")
    gh("release", "upload", tag, str(directory / "dev.yml"), "--repo", repo, "--clobber")
    gh("api", "-X", "PATCH", f"repos/{repo}/git/refs/tags/{tag}", "-f", f"sha={commit}", "-F", "force=true")
    gh("release", "edit", tag, "--repo", repo, "--prerelease", "--latest=false", "--target", commit,
       "--title", "EAR Desktop Dev Rolling Build", "--notes", f"Rolling {platforms} build `{version}` from `{commit[:12]}`.")

    names = [asset["name"] for asset in release_assets(repo, release["id"])]
    candidates = prune_candidates(names, version, WINDOWS_ASSET, windows_assets)
    if macos_directory is not None:
        candidates += prune_candidates(names, version, MACOS_ASSET, macos_assets)
    for asset in candidates:
        gh("release", "delete-asset", tag, asset, "--repo", repo, "--yes")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("validate", "validate-macos", "publish-dev"))
    parser.add_argument("channel", choices=("dev", "latest"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("--macos-directory", type=Path, help="also publish the matching macOS artifact (publish-dev)")
    args = parser.parse_args()
    if args.command == "validate":
        validate_artifact(args.directory, args.channel)
    elif args.command == "validate-macos":
        validate_macos_artifact(args.directory, args.channel)
    else:
        require(args.channel == "dev", "publish-dev requires the dev channel")
        publish_dev(args.directory, args.macos_directory)


if __name__ == "__main__":
    main()

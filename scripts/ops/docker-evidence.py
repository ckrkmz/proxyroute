"""Bind a Trivy CycloneDX runtime inventory to the exact Docker image scanned."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys


DIGEST = r"sha256:[0-9a-f]{64}"
TRIVY = "aquasecurity:trivy:"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load(path):
    return json.loads(path.read_bytes())


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def make_record(sbom, image, image_id, platform, version, commit, recipe_commit, run):
    require(all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (commit, recipe_commit)),
            "Expected source and Dockerfile commit SHAs")
    require(re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", run), "Expected run ID and attempt")
    require(re.fullmatch(DIGEST, image_id), "Expected a Docker configuration digest")
    require(platform in {"linux/amd64", "linux/arm64"}, "Unexpected Docker platform")
    is_candidate = image == "proxyroute:check"
    require(is_candidate or re.fullmatch(rf"ghcr\.io/[a-z0-9._/-]+@{DIGEST}", image),
            "Platform images must be identified by GHCR digest")
    report = load(sbom)
    require(report.get("bomFormat") == "CycloneDX" and report.get("specVersion") in {"1.5", "1.6", "1.7"},
            "Expected a CycloneDX image inventory")
    root = report["metadata"]["component"]
    props = [(prop["name"], prop["value"]) for prop in root.get("properties", [])]
    require(root.get("type") == "container" and (TRIVY + "ImageID", image_id) in props,
            "Inventory describes a different image configuration")
    for label, value in {"org.opencontainers.image.revision": commit, "org.opencontainers.image.version": version}.items():
        require((TRIVY + "Labels:" + label, value) in props, f"Inventory lacks the expected {label} label")
    require(is_candidate or (TRIVY + "RepoDigest", image) in props, "Inventory lacks the expected published image digest")
    components = report["components"]
    require(any(re.match(r"pkg:apk/(?:[^/@]+/)?ffmpeg@", c.get("purl", "")) and c.get("version") for c in components),
            "Inventory is missing the installed Alpine FFmpeg package")
    require(any(c.get("purl", "").startswith("pkg:npm/next@") and c.get("version") for c in components),
            "Inventory is missing the installed Next.js package")
    return {
        "format": "proxyroute-docker-evidence-v1",
        "source_commit": commit,
        "dockerfile_commit": recipe_commit,
        "run": run,
        "platform": platform,
        "version": version,
        "image": image,
        "image_id": image_id,
        "sbom_sha256": sha256(sbom),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    for mode in ("record", "verify"):
        cmd = commands.add_parser(mode)
        cmd.add_argument("directory", type=Path)
        cmd.add_argument("platform")
        cmd.add_argument("version")
        cmd.add_argument("commit")
        cmd.add_argument("recipe_commit")
        cmd.add_argument("run")
        cmd.add_argument("image", help="Exact scanned image reference (record); GHCR repository prefix (verify)")
        if mode == "record":
            cmd.add_argument("image_id", help="Image ID from a matching Docker inspection")
    args = vars(parser.parse_args())
    directory = args.pop("directory")
    mode = args.pop("mode")
    platform = args["platform"]
    require(platform in {"linux/amd64", "linux/arm64"}, "Unexpected Docker platform")
    arch = platform.split("/")[1]
    sbom = directory / f"{arch}.cdx.json"
    evidence = directory / f"{arch}.evidence.json"
    if mode == "record":
        record = make_record(sbom, **args)
        evidence.write_text(json.dumps(record, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    else:
        record = load(evidence)
        image = record["image"]
        if args["image"] == "proxyroute:check":
            require(image == args["image"], "Expected a check candidate image")
        else:
            require(image.startswith(args["image"] + "@"), "Inventory describes an unexpected GHCR repository")
        args.update(image=image, image_id=record["image_id"])
        require(record == make_record(sbom, **args), "Docker evidence does not match the scanned image")
        print(image)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"docker-evidence: {error}", file=sys.stderr)
        sys.exit(1)

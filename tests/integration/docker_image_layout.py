#!/usr/bin/env python3
"""Observe real nested bind mounts using only disposable local fixtures."""

import json
import os
import pathlib
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]


def run(command, *, env=None, timeout=120):
    subprocess.run(command, cwd=ROOT, env=env, timeout=timeout, check=True)


def main():
    if os.getuid() == 0:
        raise SystemExit("run as a non-root user owning the disposable fixture")
    image = sys.argv[1] if len(sys.argv) == 2 else "gallerygo:local"
    if len(sys.argv) > 2 or not image or image.startswith("-"):
        raise SystemExit("usage: docker_image_layout.py [local-image]")
    env = os.environ.copy()
    env.update(
        CGO_ENABLED="0", GOPROXY="off", GOSUMDB="off", GALLERYGO_ENABLE_LARGE_TESTS="0",
        GOMAXPROCS="2", GOMEMLIMIT="768MiB", GOFLAGS="-p=1 -mod=readonly",
    )
    with tempfile.TemporaryDirectory(prefix="gallerygo-layout-check-") as tmp:
        base = pathlib.Path(tmp)
        if "," in tmp:
            raise SystemExit("temporary directory path cannot contain a comma")
        source = base / "source"
        source.mkdir(mode=0o700)
        (source / ".marker").write_bytes(b"disposable marker")
        original = source / "original.png"
        original.write_bytes(b"disposable original canary")
        original.chmod(0o400)
        gallery = source / ".gallerygo"
        gallery.mkdir(mode=0o700)
        for name in ("tmp", "variants"):
            (gallery / name).mkdir(mode=0o700)
        foreign = base / "foreign"
        foreign.mkdir(mode=0o700)
        for name in ("tmp", "variants"):
            (foreign / name).mkdir(mode=0o700)
        binary = base / "check"
        config = base / "config.json"
        config.write_text(json.dumps({
            "listen": "0.0.0.0:8080", "base_url": "https://localhost:8443",
            "database": "/data/gallerygo.db", "cache_root": "/cache", "web_root": "/app/web",
            "sources": [{"name": "fixture", "root": "/fixture/source", "marker": ".marker"}],
        }))
        run(["go", "test", "-p", "1", "-c", "-o", str(binary), "./internal/media"], env=env)
        before = original.stat()
        scenarios = [
            ("matching source-local bind", gallery, None, "observed"),
            ("foreign gallery bind", foreign, None, "unavailable"),
            ("source root as gallery", source, None, "unavailable"),
            ("foreign nested tmp bind", gallery, "tmp", "unavailable"),
            ("foreign nested variants bind", gallery, "variants", "unavailable"),
        ]
        for label, chosen, nested, expected in scenarios:
            print(f"Checking {label}", flush=True)
            executable = "/usr/local/libexec/gallerygo-layout-test"
            common = [
                "docker", "run", "--rm", "--pull=never", "--network=none", "--read-only",
                "--user", f"{os.getuid()}:{os.getgid()}", "--cap-drop=ALL",
                "--security-opt=no-new-privileges:true", "--pids-limit=128",
                "--memory=512m", "--cpus=2",
                "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777",
                "--mount", f"type=bind,src={source},dst=/fixture/source,readonly",
                "--mount", f"type=bind,src={chosen},dst=/fixture/source/.gallerygo",
            ]
            if nested:
                common += ["--mount", f"type=bind,src={foreign / nested},dst=/fixture/source/.gallerygo/{nested}"]
            run(common + [
                "--mount", f"type=bind,src={binary},dst={executable},readonly",
                "-e", "GOMAXPROCS=2", "-e", "GOMEMLIMIT=256MiB",
                "-e", "GALLERYGO_TEST_IMAGE_LAYOUT_ROOT=/fixture/source",
                "-e", f"GALLERYGO_TEST_IMAGE_LAYOUT_EXPECT={expected}",
                "--entrypoint", executable, image,
                "-test.run", "^TestObservedGalleryNestedContainerMount$", "-test.v", "-test.timeout=90s",
            ])
            private_tmpfs = f"rw,nosuid,nodev,noexec,size=32m,uid={os.getuid()},gid={os.getgid()},mode=0700"
            doctor = common + [
                "--tmpfs", f"/data:{private_tmpfs}", "--tmpfs", f"/cache:{private_tmpfs}",
                "--mount", f"type=bind,src={config},dst=/fixture/config.json,readonly",
                "-e", "GOMAXPROCS=2", "-e", "GOMEMLIMIT=256MiB",
                "--entrypoint", "/bin/sh", image, "-ec",
                "gallerygo migrate --config /fixture/config.json >/dev/null; "
                "exec gallerygo doctor --config /fixture/config.json --image-storage",
            ]
            result = subprocess.run(doctor, cwd=ROOT, timeout=120, capture_output=True, text=True, check=False)
            report = json.loads(result.stdout)
            item = report["image_storage"]
            if report["legacy_image_review"] != {"held_rows": 0, "current_preset_conflicts": 0}:
                raise RuntimeError("unexpected cache reservations in a fresh database")
            if len(item) != 1 or item[0]["root_name"] != "fixture" or item[0]["state"] != expected:
                raise RuntimeError(f"unexpected doctor observation: {report}")
            if expected == "observed" and result.returncode != 0:
                raise RuntimeError("doctor rejected the matching nested bind")
            if expected == "unavailable" and (result.returncode == 0 or item[0].get("reason") != "IMAGE_LAYOUT_UNAVAILABLE"):
                raise RuntimeError("doctor accepted the foreign nested bind")
        after = original.stat()
        if (before.st_ino, before.st_mode, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_mode, after.st_size, after.st_mtime_ns):
            raise RuntimeError("disposable original metadata changed")
        if original.read_bytes() != b"disposable original canary":
            raise RuntimeError("disposable original content changed")
        for root in (gallery, foreign):
            for name in ("tmp", "variants"):
                if list((root / name).iterdir()):
                    raise RuntimeError("layout observation created an artifact")
    print("PASS: read-only source and nested bind observations in a local container")


if __name__ == "__main__":
    main()

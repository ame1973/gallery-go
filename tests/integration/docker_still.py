#!/usr/bin/env python3
"""Check the inactive still renderer in a disposable hardened container.

The generated fixtures and test binaries contain no source media or credentials.
Go dependencies must already be present in the local module cache, and Docker
must use a local daemon. The codec container has no network; this check does not
enable publication or touch Compose volumes.
"""

import os
import pathlib
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]


def run(command, *, env=None, timeout=120):
    subprocess.run(command, cwd=ROOT, env=env, timeout=timeout, check=True)


def main():
    image = sys.argv[1] if len(sys.argv) == 2 else "gallerygo:local"
    if len(sys.argv) > 2 or not image or image.startswith("-"):
        raise SystemExit("usage: docker_still.py [local-image]")
    env = os.environ.copy()
    env.update(
        CGO_ENABLED="0",
        GOPROXY="off",
        GOSUMDB="off",
        GALLERYGO_ENABLE_LARGE_TESTS="0",
        GOMAXPROCS="2",
        GOMEMLIMIT="768MiB",
        GOFLAGS="-p=1 -mod=readonly",
    )
    checks = [
        (
            "./internal/sandbox",
            "^TestStillRendererContainer(PixelsAndOrientation|DeniesOtherAuthorities|"
            "ScalesPresetDimensions|RejectsInvalidInputAndPreservesAlpha)$",
        ),
        ("./internal/media", "^TestPreparedStillRendersInContainerWithoutPublishing$"),
    ]
    with tempfile.TemporaryDirectory(prefix="gallerygo-still-check-") as tmp:
        if "," in tmp:
            raise SystemExit("temporary directory path cannot contain a comma")
        for index, (package, test_pattern) in enumerate(checks):
            binary = pathlib.Path(tmp) / f"check-{index}"
            run(["go", "test", "-p", "1", "-c", "-o", str(binary), package], env=env)
            executable = "/usr/local/libexec/gallerygo-still-test"
            run(
                [
                    "docker", "run", "--rm", "--pull=never", "--network=none",
                    "--read-only", "--user", "65532:65532", "--cap-drop=ALL",
                    "--security-opt=no-new-privileges:true", "--pids-limit=128",
                    "--memory=768m", "--cpus=2",
                    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777",
                    "--mount", f"type=bind,src={binary},dst={executable},readonly",
                    "-e", "GOMAXPROCS=2", "-e", "GOMEMLIMIT=256MiB",
                    "-e", "GALLERYGO_TEST_STILL_RENDER=1", "--entrypoint", executable,
                    image, "-test.run", test_pattern, "-test.v", "-test.timeout=90s",
                ]
            )
    print("PASS: isolated still-render tests in the specified local image")


if __name__ == "__main__":
    main()

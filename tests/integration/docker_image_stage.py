#!/usr/bin/env python3
"""Run the private renderer and atomic install only against disposable mounts."""

import os
import pathlib
import struct
import subprocess
import sys
import tempfile
import zlib

ROOT = pathlib.Path(__file__).resolve().parents[2]


def chunk(name, data):
    return struct.pack('!I', len(data)) + name + data + struct.pack('!I', zlib.crc32(name + data))


def main():
    image = sys.argv[1] if len(sys.argv) == 2 else 'gallerygo:local'
    if os.getuid() == 0 or len(sys.argv) > 2 or not image or image.startswith('-'):
        raise SystemExit('run as a non-root user: docker_image_stage.py [local-image]')
    env = dict(os.environ, CGO_ENABLED='0', GOPROXY='off', GOMAXPROCS='2',
               GALLERYGO_ENABLE_LARGE_TESTS='0', GOMEMLIMIT='768MiB', GOFLAGS='-p=1 -mod=readonly')
    with tempfile.TemporaryDirectory(prefix='gallerygo-image-stage-') as tmp:
        if ',' in tmp:
            raise SystemExit('temporary directory path cannot contain a comma')
        base = pathlib.Path(tmp)
        binary = base / 'stage.test'
        subprocess.run(['go', 'test', '-c', '-o', str(binary), './internal/media'],
                       cwd=ROOT, env=env, check=True, timeout=120)
        source = base / 'source'
        source.mkdir(mode=0o700)
        (source / '.marker').write_bytes(b'disposable stage fixture')
        original = source / 'owned.png'
        data = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!IIBBBBB', 3, 2, 8, 6, 0, 0, 0)) +
                chunk(b'IDAT', zlib.compress((b'\0' + b'\x20\x60\x90\xff' * 3) * 2)) + chunk(b'IEND', b''))
        original.write_bytes(data)
        original.chmod(0o400)
        before = original.stat()
        gallery = source / '.gallerygo'
        foreign = base / 'foreign'
        for root in (gallery, foreign):
            root.mkdir(mode=0o700)
            for name in ('tmp', 'variants'):
                (root / name).mkdir(mode=0o700)
            root.chmod(0o500)
        executable = '/usr/local/libexec/gallerygo-stage-test'
        try:
            for label in ('foreign', 'read-only', 'writable-parent', 'symlink', 'publish', 'install'):
                print('Checking', label, flush=True)
                gallery.chmod(0o700 if label == 'writable-parent' else 0o500)
                chosen = foreign if label == 'foreign' else gallery
                flags = ',readonly' if label == 'read-only' else ''
                mode = label if label in ('publish', 'install') else 'reject'
                link = gallery / 'variants' / 'input-revision'
                if mode == 'publish':
                    # Watch the first move into an empty preset directory before testing replay.
                    for directory in (link, link / 'thumb_320', link / 'thumb_320' / '1'):
                        directory.mkdir(mode=0o700)
                if label == 'symlink':
                    link.symlink_to('../tmp')
                subprocess.run([
                    'docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
                    '--user', f'{os.getuid()}:{os.getgid()}', '--cap-drop=ALL',
                    '--security-opt=no-new-privileges:true', '--pids-limit=128', '--memory=768m', '--cpus=2',
                    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777',
                    '--mount', f'type=bind,src={binary},dst={executable},readonly',
                    '--mount', f'type=bind,src={source},dst=/fixture/source,readonly',
                    '--mount', f'type=bind,src={chosen},dst=/fixture/source/.gallerygo{flags}',
                    '-e', 'GOMAXPROCS=2', '-e', 'GOMEMLIMIT=256MiB', '-e', f'GALLERYGO_STAGE_FIXTURE={mode}',
                    '--entrypoint', executable, image, '-test.run',
                    '^TestSourcePublicationContainer$' if mode == 'publish' else '^TestSourceStageContainer$',
                    '-test.v', '-test.timeout=60s',
                ], cwd=ROOT, check=True, timeout=90)
                if mode == 'publish' and len(list((link / 'thumb_320' / '1').glob('*.webp'))) != 1:
                    raise RuntimeError('missing first publication')
                if label == 'symlink':
                    if not link.is_symlink():
                        raise RuntimeError('fixture symlink replaced')
                    link.unlink()
                for root in (foreign, gallery):
                    if list((root / 'tmp').iterdir()):
                        raise RuntimeError('unexpected temporary data')
                    if (mode == 'reject' or root == foreign) and list((root / 'variants').iterdir()):
                        raise RuntimeError('unsafe output')
                after = original.stat()
                if (before.st_ino != after.st_ino or before.st_mode != after.st_mode or
                        before.st_mtime_ns != after.st_mtime_ns or original.read_bytes() != data):
                    raise RuntimeError('original changed')
            if len(list((gallery / 'variants').rglob('*.webp'))) != 2:
                raise RuntimeError('missing source-local output')
        finally:
            for root in (gallery, foreign):
                root.chmod(0o700)
    print('PASS: source-local WebP staging, transactional publication and authorized reads')


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""Exercise native indexed ingestion in a rootless, read-only, ephemeral image."""
import base64
import hashlib
import http.client
import http.cookiejar
import http.server
import json
import os
from pathlib import Path
import secrets
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import zlib


def docker(*args, input=None, env=None, executable="docker"):
    result = subprocess.run([executable, *args], input=input, text=True, env=env,
                            capture_output=True, timeout=60, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"Docker operation {executable} {args[0]} failed: {result.stderr}")
    return (result.stdout + result.stderr if args[0] == "logs" else result.stdout).strip()


def png_chunk(kind, data):
    return struct.pack("!I", len(data)) + kind + data + struct.pack("!I", zlib.crc32(kind + data))


def png(width, height):
    pixels = b"".join(b"\x00" + b"\x20\x60\x90\xff" * width for _ in range(height))
    return (b"\x89PNG\r\n\x1a\n" +
            png_chunk(b"IHDR", struct.pack("!IIBBBBB", width, height, 8, 6, 0, 0, 0)) +
            png_chunk(b"IDAT", zlib.compress(pixels)) + png_chunk(b"IEND", b""))


def png_exif():
    data = bytearray(107)
    data[:2] = b"II"
    struct.pack_into("<HIH", data, 2, 42, 8, 2)
    struct.pack_into("<HHII", data, 10, 0x0112, 3, 1, 6)
    struct.pack_into("<HHII", data, 22, 0x8769, 4, 1, 38)
    struct.pack_into("<H", data, 38, 3)
    struct.pack_into("<HHII", data, 40, 0x9003, 2, 20, 80)
    struct.pack_into("<HHII", data, 52, 0x9011, 2, 7, 100)
    struct.pack_into("<HHII", data, 64, 0x9291, 2, 4, 0x00333231)
    data[80:100], data[100:107] = b"2026:11:05 12:34:56\x00", b"+08:00\x00"
    return bytes(data)


def animated_png():
    data = (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack("!IIBBBBB", 1, 1, 8, 6, 0, 0, 0)) +
            png_chunk(b"eXIf", png_exif()) + png_chunk(b"acTL", struct.pack("!II", 2, 2)))
    for sequence, denominator, pixel in ((0, 10, b"\x20\x60\x90\xff"), (1, 5, b"\xff\xff\xff\xff")):
        data += png_chunk(b"fcTL", struct.pack("!IIIIIHHBB", sequence, 1, 1, 0, 0, 1, denominator, 0, 0))
        pixels = zlib.compress(b"\x00" + pixel)
        data += png_chunk(b"IDAT", pixels) if sequence == 0 else png_chunk(b"fdAT", struct.pack("!I", 2) + pixels)
    return data + png_chunk(b"IEND", b"")


def animated_gif():
    # Two real 1x1 LZW images, with positive centisecond delays and two repeats.
    data = (b"GIF89a" + struct.pack("<HHBBB", 1, 1, 0x80, 0, 0) +
            b"\x00\x00\x00\xff\xff\xff\x21\xff\x0bNETSCAPE2.0\x03\x01\x02\x00\x00")
    for delay, pixel in ((10, 0), (20, 1)):
        data += b"\x21\xf9\x04\x00" + struct.pack("<H", delay) + b"\x00\x00"
        data += b"\x2c" + struct.pack("<HHHHB", 0, 0, 1, 1, 0)
        # Clear, one palette index, end-of-information: three 3-bit LSB-first codes.
        data += b"\x02\x02" + struct.pack("<H", 4 | (pixel << 3) | (5 << 6)) + b"\x00"
    return data + b"\x3b"


def animated_webp():
    fixtures = json.loads((Path(__file__).resolve().parent.parent / "fixtures" / "webp.json").read_text())
    data = bytearray(base64.b64decode(fixtures["animated"], validate=True))
    assert data[12:16] == b"VP8X"
    data[20] |= 8
    exif = png_exif()
    data += b"EXIF" + struct.pack("<I", len(exif)) + exif
    if len(exif) % 2:
        data += b"\x00"
    struct.pack_into("<I", data, 4, len(data) - 8)
    return bytes(data)


class Proxy(http.server.BaseHTTPRequestHandler):
    # This TLS reverse proxy is a test client boundary, not a product endpoint.
    def forward(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.backend_port, timeout=10)
        excluded = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
                    "te", "trailer", "transfer-encoding", "upgrade", "host"}
        try:
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            headers = {name: value for name, value in self.headers.items() if name.lower() not in excluded}
            # Simulate broken forwarding only during anonymous checks, before sign-in.
            fault = getattr(self.server, "check_fault", None)
            if fault == "marker" and headers.get("Cookie", "").startswith("__Host-gallerygo_logout-"):
                del headers["Cookie"]
            if fault == "conflict-request" and headers.get("Cookie") == "__Host-gallerygo_session-conflict=1":
                del headers["Cookie"]
            if fault == "origin" and "Origin" in headers:
                headers["Origin"] = f"https://127.0.0.1:{self.server.server_port}"
            connection.request(self.command, self.path, body=body, headers=headers)
            response = connection.getresponse()
            data = response.read()
            self.send_response(response.status)
            if fault != "hsts":
                self.send_header("Strict-Transport-Security", "max-age=86400")
            if fault == "cache":
                self.send_header("Cache-Control", "public")
            # HEAD and 304 may describe the full representation despite having no body.
            bodyless = self.command == "HEAD" or response.status in (204, 304)
            if not bodyless:
                excluded.add("content-length")
            for name, value in response.getheaders():
                # Omit only the first successful confirmation, not the marker or credential expiry.
                if (getattr(self.server, "omit_logout_confirmation", False) and
                        self.path == "/api/v2/auth/me" and response.status == 401 and
                        name.lower() == "x-gallerygo-logout-confirmed" and value == "true"):
                    self.server.omit_logout_confirmation = False
                    continue
                if name.lower() == "set-cookie" and value.startswith("__Host-gallerygo_session-conflict="):
                    if fault == "conflict-response":
                        continue
                    if fault == "conflict-duplicate":
                        self.send_header(name, value)
                    if fault == "conflict-path":
                        value = value.replace("Path=/", "Path=/api")
                if name.lower() not in excluded:
                    self.send_header(name, value)
            if not bodyless:
                self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
        finally:
            connection.close()

    do_GET = do_POST = do_PATCH = do_PUT = do_DELETE = do_HEAD = forward

    def log_message(self, *_args):
        pass


class API:
    def __init__(self, origin, certificate):
        self.origin, self.csrf = origin, ""
        self.identity = None
        context = ssl.create_default_context(cafile=str(certificate))
        self.cookies = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=context),
            urllib.request.HTTPCookieProcessor(self.cookies),
        )

    def refresh_csrf(self):
        current, _ = self.request("GET", "/auth/csrf")
        identity = (current["user_id"], current["session_id"])
        if self.identity is not None:
            assert identity == self.identity, "Container test session changed unexpectedly"
        self.identity = identity
        self.csrf = current["token"]

    def request(self, method, path, body=None, status=200, headers=None, raw=False):
        if method not in ("GET", "HEAD") and path != "/auth/login":
            self.refresh_csrf()
        fields = dict(headers or {})
        data = None if body is None else json.dumps(body).encode()
        if data is not None:
            fields["Content-Type"] = "application/json"
        if method not in ("GET", "HEAD"):
            fields["Origin"] = self.origin
            fields.setdefault("Idempotency-Key", str(uuid.uuid4()))
            if self.csrf:
                fields["X-CSRF-Token"] = self.csrf
        request = urllib.request.Request(self.origin + "/api/v2" + path, data, fields, method=method)
        try:
            response = self.opener.open(request, timeout=10)
        except urllib.error.HTTPError as failure:
            response = failure
        with response:
            result = response.read()
            assert response.status == status, (method, path, response.status, status, result)
            assert response.headers["Cache-Control"] == "private, no-store"
            return (result if raw else json.loads(result or b"null")), response.headers

    def scan(self, source, mode="full", expected="succeeded"):
        job, _ = self.request("POST", "/admin/scans", {"mode": mode, "source_id": source}, status=202)
        deadline = time.monotonic() + 30
        while True:
            current, _ = self.request("GET", "/admin/jobs/" + job["id"])
            if current["status"] not in ("queued", "running"):
                assert current["status"] == expected, current
                assert current["done"] == sum(current[key] for key in ("succeeded", "failed", "skipped", "cancelled"))
                return current
            assert time.monotonic() < deadline, current
            time.sleep(0.05)


def oriented_jpeg():
    # Synthetic 12x7 Go encoder fixture shared with scan-input-diagnostics.spec.ts.
    photo = base64.b64decode(
        "/9j/2wCEAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDIB"
        "CQkJDAsMGA0NGDIhHCEyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMv/AABEIAAcA"
        "DAMBIgACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFB"
        "BhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0"
        "dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz"
        "9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIy"
        "gQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqC"
        "g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/"
        "2gAMAwEAAhEDEQA/APn+iiigD//Z"
    )
    exif = b"Exif\0\0II" + struct.pack("<HIHHHIHI", 42, 8, 1, 0x112, 3, 1, 6, 0) + b"\0\0"
    return photo[:2] + b"\xff\xe1" + struct.pack(">H", len(exif) + 2) + exif + photo[2:]


def check_previews(api, anonymous, identities, expected_count=6):
    deadline = time.monotonic() + 20
    urls = []
    for name, (media_id, revision) in identities.items():
        if not name.endswith((".png", ".jpg")):
            continue
        while True:
            page, _ = api.request("GET", f"/media/{media_id}/variants")
            if len(page["items"]) >= 2:
                break
            if time.monotonic() > deadline:
                jobs, _ = api.request("GET", "/admin/jobs")
                raise AssertionError([(j["kind"], j["status"], j["error_code"]) for j in jobs["items"]])
            time.sleep(0.15)
        assert len(page["items"]) == 2
        assert {v["preset_key"] for v in page["items"]} == {"thumb_320", "display_1920"}
        for item in page["items"]:
            assert item["revision_id"] == revision and item["mime"] == "image/webp"
            expected = (7, 12) if name.endswith(".jpg") else (12 if name == "first.png" else 13, 7)
            assert (item["width"], item["height"]) == expected, item
            path = f"/media/{media_id}/variants/{item['id']}/content"
            assert item["content_url"] == "/api/v2" + path
            urls.append(path)
            data, headers = api.request("GET", path, raw=True)
            assert data[:4] == b"RIFF" and data[8:12] == b"WEBP" and headers["Content-Type"] == "image/webp"
            assert hashlib.sha256(data).hexdigest() == item["sha256"] and len(data) == item["size_bytes"]
            _, head = api.request("HEAD", path, raw=True)
            assert head["ETag"] == headers["ETag"]
            part, _ = api.request("GET", path, status=206, headers={"Range": "bytes=0-3"}, raw=True)
            assert part == b"RIFF"
            api.request("GET", path, status=304, headers={"If-None-Match": headers["ETag"]}, raw=True)
            _, denied = anonymous.request("GET", path, status=401, headers={"Range": "bytes=0-3"})
            assert "ETag" not in denied
    jobs, _ = api.request("GET", "/admin/jobs?status=succeeded")
    previews = [j for j in jobs["items"] if j["kind"] == "variant_still"]
    assert len(previews) == len(urls) == expected_count and all(j["status"] == "succeeded" for j in previews), previews
    return sorted(urls)


def check_cookie_upgrade(api, credentials, previous, rating, saved):
    # Keep the original jar through the upgrade. Check attributes and identity,
    # never write cookie values to the fixture or test output.
    legacy = "__Host-gallerygo_session"
    assert [cookie.name for cookie in api.cookies] == [legacy]
    current, _ = api.request("POST", "/auth/login", credentials)
    assert current["id"] == previous["id"] and current["session_id"] != previous["session_id"]
    assert len(api.cookies) == 1
    cookie = next(iter(api.cookies))
    assert cookie.name.startswith(legacy + "-") and len(cookie.name) == len(legacy) + 33
    assert cookie.secure and cookie.path == "/" and not cookie.domain_specified
    assert cookie.has_nonstandard_attr("HttpOnly") and cookie.get_nonstandard_attr("SameSite") == "Lax"
    assert api.request("GET", "/auth/me")[0] == current
    sessions, _ = api.request("GET", "/auth/sessions")
    assert not sessions["has_more"]
    assert [(item["id"], item["current"]) for item in sessions["items"]] == [(current["session_id"], True)]
    assert api.request("GET", rating)[0] == saved
    api.identity = (current["id"], current["session_id"])
    api.request("POST", "/auth/logout", status=204)
    assert len(api.cookies) == 1
    marker = next(iter(api.cookies))
    assert marker.name.startswith("__Host-gallerygo_logout-") and marker.value == "1"
    assert marker.secure and not marker.domain_specified and marker.has_nonstandard_attr("HttpOnly")
    _, headers = api.request("GET", "/auth/me", status=401)
    assert headers["X-GalleryGo-Session-Cookie"] == "absent"
    api.request("GET", rating, status=401)


def preview_mounts(volume, readonly=False):
    gallery = f"type=volume,src={volume},dst=/source/.gallerygo,volume-subpath=.gallerygo,volume-nocopy"
    return ["--mount", f"type=volume,src={volume},dst=/source,readonly,volume-nocopy",
            "--mount", gallery + (",readonly" if readonly else "")]


def preview_snapshot(api, anonymous, identities):
    previews = {}
    for path in check_previews(api, anonymous, identities, expected_count=4):
        data, headers = api.request("GET", path, raw=True)
        previews[path] = (headers["ETag"], hashlib.sha256(data).hexdigest())
    assert len(previews) == 4
    return previews


def check_hidden_previews(api, previews):
    for path, (etag, _) in previews.items():
        for method, headers in [("GET", {}), ("HEAD", {}), ("GET", {"Range": "bytes=0-3"}),
                                ("GET", {"If-None-Match": etag})]:
            body, denied = api.request(method, path, status=404, headers=headers, raw=True)
            assert "ETag" not in denied and "Content-Range" not in denied
            if method == "HEAD":
                assert not body
            else:
                assert json.loads(body)["code"] == "NOT_FOUND"


def create_reader(admin, policy):
    credentials = {"username": "history-reader", "password": secrets.token_urlsafe(32)}
    account, _ = admin.request("POST", "/admin/users", credentials, status=201)
    group, _ = admin.request("POST", "/admin/groups", {"name": "Readers"}, status=201)
    for path in (f"/admin/users/{account['id']}/groups", policy):
        current, headers = admin.request("GET", path)
        assert current["group_ids"] == []
        admin.request("PUT", path, {"group_ids": [group["id"]]}, headers={"If-Match": headers["ETag"]})
    return credentials, account["id"]


def save_reader_history(admin, reader, policy, album, *, filed=False):
    credentials, account_id = create_reader(admin, policy)
    session, _ = reader.request("POST", "/auth/login", credentials)
    assert session["id"] == account_id and session["role"] == "user"
    favorite = {}
    if filed:
        folder, _ = reader.request("POST", "/favorite-collections", {"name": "旅行 & Family"}, status=201)
        favorite["collection_id"] = folder["id"]
    return save_album_history(reader, album, favorite)


def save_album_history(reader, album, favorite=None):
    history = []
    for path, method, body, field, expected in (
        (f"/albums/{album}/rating", "PUT", {"rating": 2}, "rating", 2),
        (f"/favorites/{album}", "PUT", favorite or {}, "favorited", True),
        (f"/albums/{album}/views", "POST", None, "view_count", 1),
    ):
        headers = {"Idempotency-Key": str(uuid.uuid4())}
        if method == "PUT":
            headers["If-Match"] = reader.request("GET", path)[1]["ETag"]
        value, response = reader.request(method, path, body, headers=headers)
        assert value[field] == expected and value["album_id"] == album
        history.append((path, method, body, headers, value, response["ETag"]))
    return history


def check_reader_history(reader, history, visible):
    # Reuse only the request key and original precondition; obtain fresh CSRF for each retry.
    for path, method, body, headers, saved, etag in history:
        # Read on both sides of the retry to catch lost state or a duplicated view.
        for verb, data, fields in (("GET", None, {}), (method, body, headers), ("GET", None, {})):
            value, response = reader.request(verb, path, data, status=200 if visible else 404, headers=fields)
            if visible:
                assert value == saved and etag and response["ETag"] == etag
            else:
                assert value["code"] == "NOT_FOUND" and "ETag" not in response
                assert not value.keys() & saved.keys()


def check_hardlink_rescans(admin, reader, source, source_id, album, held, identities, held_history):
    def check_hidden():
        for viewer in (admin, reader):
            for suffix in ("", "/media"):
                result, headers = viewer.request("GET", f"/albums/{held}{suffix}", status=404)
                assert result["code"] == "NOT_FOUND" and "ETag" not in headers
        check_reader_history(reader, held_history, visible=False)

    def rescan():
        job = admin.scan(source_id, expected="failed")
        issues, _ = admin.request("GET", f"/admin/jobs/{job['id']}/issues")
        assert sorted((i["error_code"], i["relative_path"]) for i in issues["items"]) == [
            ("UNSAFE_ENTRY", "Album/linked.png"), ("UNSAFE_ENTRY", "Held/only.png")]
        for viewer in (admin, reader):
            recovered, _ = viewer.request("GET", f"/albums/{album}/media")
            assert [(i["id"], i["revision"]) for i in recovered["items"]] == [identities["first.png"]]
            for name in ("linked.png", "only.png"):
                hidden = "/media/" + identities[name][0]
                viewer.request("GET", hidden, status=404)
                viewer.request("GET", hidden + "/variants", status=404)
                for method, fields in (("GET", {}), ("HEAD", {"Range": "bytes=0-3"}),
                                       ("GET", {"Range": "bytes=0-3"}), ("GET", {"If-None-Match": "*"})):
                    body, headers = viewer.request(method, hidden + "/original", status=404, headers=fields, raw=True)
                    assert "ETag" not in headers and "Content-Range" not in headers
                    if method == "HEAD":
                        assert not body
                    else:
                        assert json.loads(body)["code"] == "NOT_FOUND"

    check_hidden()
    rescan()
    check_hidden()
    for viewer in (admin, reader):
        assert [item["id"] for item in viewer.request("GET", "/albums")[0]["items"]] == [album]

    # Simulate an external addition in this test's disposable folder. Never
    # remove either link or change an indexed file to make the rescan pass.
    added = source / "Held" / "independent.png"
    data = png(15, 7)
    with added.open("xb") as output:
        output.write(data)
    added.chmod(0o444)
    before = added.stat()
    rescan()
    for viewer in (admin, reader):
        detail, _ = viewer.request("GET", f"/albums/{held}")
        media, _ = viewer.request("GET", f"/albums/{held}/media")
        item, = media["items"]
        assert item["file_name"] == added.name and item["id"] != identities["only.png"][0]
        assert detail["id"] == held and detail["media_count"] == 1 and detail["cover_media_id"] == item["id"]
    after = added.stat()
    assert added.read_bytes() == data
    for field in ("st_ino", "st_mode", "st_size", "st_mtime_ns", "st_nlink"):
        assert getattr(before, field) == getattr(after, field)


def check_upgrade_diagnostics(admin, reader, anonymous, job_id, names):
    assert anonymous.request("GET", "/public/config")[0]["offline_enabled"] is False
    job = "/admin/jobs/" + job_id
    for path in ("/admin/audit?limit=100", job, job + "/attempts", job + "/issues"):
        assert anonymous.request("GET", path, status=401)[0]["code"] == "UNAUTHENTICATED"
        assert reader.request("GET", path, status=403)[0]["code"] == "ADMIN_REQUIRED"
        report, _ = admin.request("GET", path)
        if path.startswith("/admin/audit"):
            assert any(event["event_type"] == "inventory_started" and event["detail"]["job_id"] == job_id
                       for event in report["items"])
        elif path == job:
            assert report["id"] == job_id and report["status"] == "succeeded"
        snapshot = json.dumps(report)
        assert all(name not in snapshot for name in (*names, ".gallerygo/", "/source/"))


def gallery_snapshot(admin, reader, source_id, album):
    # Compare the two installations before any new writes or scan requests.
    source, _ = admin.request("GET", f"/admin/sources/{source_id}")
    assert source["scan_generation"] == 1
    (folder,) = reader.request("GET", "/favorite-collections?root=true")[0]["items"]
    path = f"/favorite-collections/{folder['id']}"
    value, headers = reader.request("GET", path)
    assert folder == value and folder["name"] == "旅行 & Family" and headers["ETag"]
    admin.request("GET", path, status=404)
    favorite, _ = reader.request("GET", f"/favorites/{album}")
    assert favorite["collection_id"] == folder["id"]
    card, _ = reader.request("GET", f"/albums/{album}")
    assert card["rating_avg"] == 3 and card["view_count"] == 1
    return reader.request("GET", "/auth/me")[0], card, folder, headers["ETag"]


def check_gallery_search(reader, anonymous, source_id, album, media, previews, visible):
    queries = {
        "/search/sources": [source_id],
        f"/albums?title_contains=ALBUM&source_id={source_id}": [album],
        f"/media?filename_contains=FIRST&kind=image&source_id={source_id}": [media["first.png"][0]],
    }
    for path, ids in queries.items():
        anonymous.request("GET", path, status=401)
        page, _ = reader.request("GET", path)
        assert [item["id"] for item in page["items"]] == (ids if visible else [])
        assert not page["has_more"] and page["next_cursor"] is None
    if visible:
        for path, expected in previews.items():
            data, headers = reader.request("GET", path, raw=True)
            assert (headers["ETag"], hashlib.sha256(data).hexdigest()) == expected
        for media_id, _ in media.values():
            reader.request("GET", f"/media/{media_id}/original", status=404)
    else:
        check_hidden_previews(reader, previews)


def recovery_drill(image, source, config, proxy, origin, certificate, upgrade_from=None, source_volume=None,
                   gallery_upgrade=False):
    # Never take an existing volume name, database path or credentials as input.
    target = docker("image", "inspect", "--format", "{{.Id}}", image)
    image = target
    if upgrade_from:
        image = docker("image", "inspect", "--format", "{{.Id}}", upgrade_from)
        if image == target:
            raise ValueError("Upgrade requires two distinct local images")
    token = uuid.uuid4().hex
    label = "org.gallerygo.recovery-fixture"
    volumes = []
    container = None
    common = ["--rm", "--pull=never", "--read-only", "--user", "65532:65532", "--cap-drop", "ALL",
              "--security-opt", "no-new-privileges:true", "--pids-limit", "128", "--memory", "512m",
              "--cpus", "2", "--tmpfs", "/tmp:noexec,nosuid,size=32m", "--tmpfs", "/cache:uid=65532,gid=65532,mode=0700"]
    command = ["--config", "/app/config/integration.yaml"]

    def verify(name):
        info = json.loads(docker("volume", "inspect", name))[0]
        if info["Name"] != name or info["Driver"] != "local" or (info["Labels"] or {}).get(label) != token:
            raise RuntimeError("Not an owned recovery volume")
        if docker("ps", "--quiet", "--filter", f"volume={name}"):
            raise RuntimeError("Recovery volume is still in use")

    def create(role):
        name = f"gallerygo-recovery-{token}-{role}"
        docker("volume", "create", "--driver", "local", "--label", f"{label}={token}", name)
        verify(name)
        volumes.append(name)
        return name

    def data(name):
        verify(name)
        return ["--mount", f"type=volume,src={name},dst=/data"]

    def settings(path):
        return ["--mount", f"type=bind,src={path},dst=/app/config/integration.yaml,readonly"]

    def offline(name, path, *args, password=None):
        return docker("run", "-i", *common, "--network=none", *data(name), *settings(path),
                      image, args[0], *command, *args[1:], input=password)

    def snapshot(name, destination=None):
        verify(name)
        target = data(destination) if destination else []
        # Both copies use an empty destination and a read-only input. Include all WAL sidecars.
        script = "cd /snapshot; test -s gallerygo.db; sha256sum gallerygo.db*"
        if destination:
            script += '; test -z "$(ls -A /data)"; cp -a -- . /data/; cd /data; test -s gallerygo.db'
        return docker("run", *common, "--network=none", "--mount",
                      f"type=volume,src={name},dst=/snapshot,readonly,volume-nocopy", *target,
                      "--entrypoint", "/bin/sh", image, "-ec", script)

    def start(name, path, worker):
        nonlocal container
        mounts = ["--mount", f"type=bind,src={source},dst=/source,readonly"]
        if source_volume:
            # The upgraded service must serve the old files without regenerating them.
            mounts = preview_mounts(source_volume, readonly=image == target)
        container = docker("run", "--detach", *common, *data(name), *settings(path), *mounts,
                           "--publish", "127.0.0.1::8080", image, "serve", *command)
        info = json.loads(docker("inspect", container))[0]
        if source_volume:
            source_mounts = {m["Destination"]: m["RW"] for m in info["Mounts"] if m.get("Name") == source_volume}
            assert source_mounts == {"/source": False, "/source/.gallerygo": image != target}
        proxy.backend_port = int(info["NetworkSettings"]["Ports"]["8080/tcp"][0]["HostPort"])
        deadline = time.monotonic() + 15
        while True:
            try:
                status = json.loads(docker("exec", container, "gallerygo", "healthcheck", *command))
                break
            except RuntimeError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.2)
        assert status == {"status": "ok", "database": "ok", "worker": worker, "sources": "ok"}, status

    def stop():
        nonlocal container
        if container:
            docker("stop", "--time", "15", container)
            container = None

    def reject_previous_form(client, credentials, form):
        rejected, headers = client.request("POST", "/auth/login", {**credentials, "intent": form["intent"]}, status=409)
        assert rejected["code"] == "VERSION_CONFLICT" and "Set-Cookie" not in headers

    thread = threading.Thread(target=proxy.serve_forever, daemon=True)
    thread.start()
    try:
        live, backup, restored = create("live"), create("backup"), create("working")
        offline(live, config, "migrate")
        secret = secrets.token_urlsafe(32)
        offline(live, config, "bootstrap-admin", "--username", "owner", "--password-stdin", password=secret + "\n")
        start(live, config, "ok")
        credentials = {"username": "owner", "password": secret}
        api = API(origin, certificate)
        api.request("POST", "/auth/login", credentials)
        user, _ = api.request("GET", "/auth/me")
        library, _ = api.request("POST", "/admin/libraries", {"name": "Recovery fixture"}, status=201)
        registration, _ = api.request("POST", "/admin/sources", {
            "library_id": library["id"], "root_name": "fixture", "minimum_files": 1,
        }, status=201)
        initial = api.scan(registration["id"])
        albums, _ = api.request("GET", "/albums")
        if upgrade_from and not source_volume:
            assert sorted(item["title"] for item in albums["items"]) == ["Album", "Held"]
            album = next(item["id"] for item in albums["items"] if item["title"] == "Album")
            held = next(item["id"] for item in albums["items"] if item["title"] == "Held")
        else:
            album = albums["items"][0]["id"]
        rating = f"/albums/{album}/rating"
        _, headers = api.request("GET", rating)
        saved, _ = api.request("PUT", rating, {"rating": 4}, headers={"If-Match": headers["ETag"]})
        assert saved["rating"] == 4
        if upgrade_from:
            media_path = f"/albums/{album}/media"
            old_media, _ = api.request("GET", media_path)
            identities = {item["file_name"]: (item["id"], item["revision"]) for item in old_media["items"]}
            expected = {"first.png", "oriented.jpg" if source_volume else "linked.png"}
            assert set(identities) == expected, "Unexpected baseline scan"
            policy = f"/admin/libraries/{library['id']}/access"
            reader, anonymous = API(origin, certificate), API(origin, certificate)
            history = save_reader_history(api, reader, policy, album, filed=gallery_upgrade)
            if gallery_upgrade:
                assert source_volume
                reader.request("GET", "/search/sources", status=404)
                previous_gallery = gallery_snapshot(api, reader, registration["id"], album)
                check_reader_history(reader, history, visible=True)
            if source_volume:
                previews = preview_snapshot(api, anonymous, identities)
            else:
                old_held, _ = api.request("GET", f"/albums/{held}/media")
                only, = old_held["items"]
                assert only["file_name"] == "only.png"
                identities["only.png"] = (only["id"], only["revision"])
                held_history = save_album_history(reader, held)
        else:
            # Unlike a persisted session, an unsubmitted form belongs to one server instance.
            pending, _ = api.request("GET", "/auth/login-intent")
        stop()
        start(live, config, "ok")
        if not upgrade_from:
            reject_previous_form(api, credentials, pending)
            before_restore, _ = api.request("GET", "/auth/login-intent")
        assert api.request("GET", "/auth/me")[0]["session_id"] == user["session_id"]
        assert api.request("GET", rating)[0] == saved
        stop()

        retained = config.with_name("backup.yaml")
        retained.write_bytes(config.read_bytes())
        digest = snapshot(live, backup)
        backup_digest = snapshot(backup, restored)
        assert snapshot(restored) == backup_digest == digest
        if upgrade_from:
            # Switch only after the old service has stopped and both copies are complete.
            image = target
            offline(restored, retained, "migrate")
            offline(restored, retained, "migrate")
            assert json.loads(offline(restored, retained, "doctor"))["schema"] == "ok"
            start(restored, retained, "ok")
            assert api.request("GET", "/auth/me")[0]["session_id"] == user["session_id"]
            if gallery_upgrade:
                # The baseline already has verified mappings and source-local artifacts.
                # Unlike the legacy upgrade, no rescan or cookie replacement is needed.
                assert gallery_snapshot(api, reader, registration["id"], album) == previous_gallery
                assert api.request("GET", rating)[0] == saved
                assert api.request("GET", media_path)[0] == old_media
                assert preview_snapshot(api, anonymous, identities) == previews
                check_upgrade_diagnostics(api, reader, anonymous, initial["id"], identities)
                check_reader_history(reader, history, visible=True)
                check_gallery_search(reader, anonymous, registration["id"], album, identities, previews, True)
                _, headers = api.request("GET", policy)
                api.request("PUT", policy, {"group_ids": []}, headers={"If-Match": headers["ETag"]})
                check_reader_history(reader, history, visible=False)
                check_gallery_search(reader, anonymous, registration["id"], album, identities, previews, False)
                stop()
                assert snapshot(live) == snapshot(backup) == digest
                return sorted(value[1] for value in previews.values())
            assert api.request("GET", "/albums")[0]["items"] == []
            api.request("GET", f"/albums/{album}", status=404)
            for media_id, _ in identities.values():
                api.request("GET", f"/media/{media_id}", status=404)
                api.request("GET", f"/media/{media_id}/variants", status=404)
            assert reader.request("GET", f"/libraries/{library['id']}")[0]["id"] == library["id"]
            check_upgrade_diagnostics(api, reader, anonymous, initial["id"], identities)
            check_reader_history(reader, history, visible=False)
            if source_volume:
                check_hidden_previews(api, previews)
                api.scan(registration["id"])
                recovered, _ = api.request("GET", media_path)
                assert {item["file_name"]: (item["id"], item["revision"]) for item in recovered["items"]} == identities
                assert preview_snapshot(api, anonymous, identities) == previews
            else:
                check_hardlink_rescans(api, reader, source, registration["id"], album, held, identities, held_history)
                history.extend(held_history)
            assert api.request("GET", rating)[0] == saved
            check_reader_history(reader, history, visible=True)
            _, headers = api.request("GET", policy)
            api.request("PUT", policy, {"group_ids": []}, headers={"If-Match": headers["ETag"]})
            check_reader_history(reader, history, visible=False)
            print("PASS: admin-only scan history; reader data and retries hidden, restored, then denied after revocation")
            check_cookie_upgrade(api, credentials, user, rating, saved)
            stop()
            assert snapshot(live) == snapshot(backup) == digest
            if source_volume:
                return sorted(digest for _, digest in previews.values())
            return
        isolated = json.loads(retained.read_text())
        isolated["worker"].update(embedded=False, required=False)
        isolated["scheduler"]["enabled"] = False
        working = config.with_name("isolated.yaml")
        working.write_text(json.dumps(isolated))
        working.chmod(0o444)
        assert json.loads(offline(restored, working, "doctor"))["schema"] == "ok"
        result = json.loads(offline(restored, working, "secure-restored-db", "--confirm-offline"))
        assert result == {"accounts": 1, "unrevoked_sessions": 1}, result
        assert json.loads(offline(restored, working, "doctor"))["database"] == "ok"
        start(restored, working, "optional")
        api.request("GET", "/auth/me", status=401)
        api.request("GET", rating, status=401)
        fresh = API(origin, certificate)
        reject_previous_form(fresh, credentials, before_restore)
        fresh.request("GET", rating, status=401)
        prepared, _ = fresh.request("GET", "/auth/login-intent")
        fresh.request("POST", "/auth/login", {**credentials, "intent": prepared["intent"]})
        current, _ = fresh.request("GET", "/auth/me")
        assert current["id"] == user["id"] and current["scope_id"] != user["scope_id"]
        assert fresh.request("GET", rating)[0] == saved
        assert fresh.request("GET", "/admin/sources/" + registration["id"])[0]["scan_generation"] == 1
        stop()
        assert snapshot(live) == snapshot(backup) == digest
        assert retained.read_bytes() == config.read_bytes()
    finally:
        proxy.shutdown()
        thread.join(timeout=5)
        stop()
        for volume in reversed(volumes):
            verify(volume)
            docker("volume", "rm", volume)


def check_proxy_cli(proxy, origin, certificate):
    script = Path(__file__).resolve().parents[2] / "deploy" / "check_proxy.py"

    def run(*args, failure=None):
        result = subprocess.run([sys.executable, "-I", str(script), *args],
                                capture_output=True, text=True, timeout=15)
        if failure:
            assert result.returncode == 1 and failure in result.stderr and not result.stdout, failure
        else:
            assert result.returncode == 0 and result.stdout.startswith("PASS:"), result.stderr

    run(origin.replace("https:", "http:"), failure="HTTPS origin only")
    run(origin + "/login", failure="HTTPS origin only")
    run(origin, failure="certificate verification failed")
    if proxy is None:
        run(origin, str(certificate))
        print("PASS: Nginx certificate trust, HSTS, cache, session and logout cookies, Origin checks")
        return
    try:
        for fault, message in (("hsts", "HSTS"), ("cache", "Cache-Control"),
                               ("marker", "Logout marker"), ("origin", "Opaque Origin"),
                               ("conflict-request", "Conflict marker request"),
                               ("conflict-response", "Conflict marker response"),
                               ("conflict-duplicate", "Conflict marker response"),
                               ("conflict-path", "Conflict marker response")):
            proxy.check_fault = fault
            run(origin, str(certificate), failure=message)
    finally:
        proxy.check_fault = None
    run(origin, str(certificate))
    print("PASS: HTTPS proxy check and detection of TLS, HSTS, cache, marker and Origin failures")


def collection_restart(admin, library, album, origin, certificate, embedded, recreate):
    credentials, account_id = create_reader(admin, f"/admin/libraries/{library['id']}/access")
    reader = API(origin, certificate)
    session, _ = reader.request("POST", "/auth/login", credentials)
    assert session["id"] == account_id and session["role"] == "user"
    device = "Desktop Chrome" if embedded else "Pixel 7"

    def browser(phase):
        fixture = {"origin": origin, "certificate": certificate.read_text(), "device": device,
                   **credentials, "collections": phase, "albumID": album}
        subprocess.run(["node", str(Path(__file__).with_name("container-previews.mjs"))],
                       input=json.dumps(fixture), text=True, timeout=60, check=True)

    def snapshot():
        def read(path):
            value, headers = reader.request("GET", path)
            assert headers["ETag"]
            return value, headers["ETag"]

        (root,) = reader.request("GET", "/favorite-collections?root=true")[0]["items"]
        folder = f"/favorite-collections/{root['id']}"
        rating, favorite = f"/albums/{album}/rating", f"/favorites/{album}"
        personal = [read(path) for path in (folder, rating, favorite)]
        assert personal[0][0] == root and root["version"] == 2
        assert personal[1][0]["rating"] == 4 and personal[1][0]["version"] == 3
        assert personal[2][0]["favorited"] and personal[2][0]["collection_id"] == root["id"]
        assert admin.request("GET", f"/albums/{album}")[0]["rating_avg"] == 4
        assert admin.request("GET", rating)[0]["rating"] is None
        assert not admin.request("GET", favorite)[0]["favorited"]
        assert not admin.request("GET", "/albums?favorite=true")[0]["items"]
        admin.request("GET", folder, status=404)
        return personal

    browser("edit")
    before = snapshot()
    recreate()
    browser("verify")
    assert snapshot() == before
    reader.request("POST", "/auth/logout", status=204)
    print(f"PASS ({device}): recreated Compose gallery retained private rating, favorite and renamed folder versions")


def compose_drill(image, source, config, proxy, origin, certificate, previews, embedded, collections):
    # Always use the checked-in model, never a local override, .env or existing project.
    project = "gallerygo-check-" + uuid.uuid4().hex
    base = Path(__file__).resolve().parents[2] / "deploy" / "compose.yaml"
    override = config.with_name("compose.check.json")
    settings = "/app/config/config.yaml"
    env = {k: v for k, v in os.environ.items() if not k.startswith("COMPOSE_")}
    env.update(GALLERYGO_PORT="0", COMPOSE_DISABLE_ENV_FILE="1")
    image_id = docker("image", "inspect", "--format", "{{.Id}}", image)
    volumes = {"metadata": project + "_metadata", "variants": project + "_variants"}
    command = ["docker", "compose", "--env-file", os.devnull, "-f", str(base)]
    runtime_user = "65532:65532"
    private = {}
    if previews:
        # Test the example's actual source/config mounts without a privileged
        # setup step. The temporary DB and cache belong to the caller too.
        command = [str(base.with_name("compose-previews.sh"))]
        env.update(GALLERYGO_SOURCE=str(source), GALLERYGO_CONFIG=str(config))
        runtime_user = f"{os.getuid()}:{os.getgid()}"
        for name in ("data", "cache"):
            directory = config.parent / name
            directory.mkdir(mode=0o700)
            private["/" + name] = directory
    project_label = "com.docker.compose.project"
    for kind in ("volume", "network", "container"):
        if docker(kind, "ls", "--quiet", "--filter", f"name={project}"):
            raise RuntimeError("Compose fixture name already exists")

    def compose(*args, input=None):
        return docker(*command[1:], "--project-name", project, "--parallel", "1", "--profile", "worker",
                      "-f", str(override), *args, input=input, env=env, executable=command[0])

    def configure(path):
        bindings = {settings: path, "/source": source}
        if previews:
            bindings["/source/.gallerygo"] = source / ".gallerygo"
        runtime = {"image": image, "pull_policy": "never", "cpus": 1, "mem_limit": "384m",
                   "volumes": [{"type": "bind", "source": str(src), "target": dst,
                                "read_only": not previews, "bind": {"create_host_path": False}}
                               for dst, src in (private if previews else bindings).items()]}
        if previews:
            runtime["user"] = runtime_user
        override.write_text(json.dumps({"services": {"app": runtime, "worker": runtime}}))
        model = json.loads(compose("config", "--format", "json"))
        assert model["name"] == project and set(model["services"]) == {"app", "worker"}
        assert model["networks"]["default"]["name"] == project + "_default"
        expected_volumes = {} if previews else {k: {"name": v} for k, v in volumes.items()}
        assert model.get("volumes", {}) == expected_volumes
        destinations = private or {"/data": "metadata", "/cache": "variants"}
        expected = {dst: str(src) for dst, src in {**bindings, **destinations}.items()}
        for name, service in model["services"].items():
            assert service["image"] == image and service["user"] == runtime_user
            assert service["read_only"] and service["cap_drop"] == ["ALL"]
            assert {v["target"]: v["source"] for v in service["volumes"]} == expected
            for mount in service["volumes"]:
                if mount["target"] in bindings or previews:
                    assert mount["type"] == "bind" and mount["bind"]["create_host_path"] is False
                    assert bool(mount.get("read_only")) == (mount["target"] in (settings, "/source"))
            ports = service.get("ports", [])
            if name == "app":
                assert len(ports) == 1 and ports[0]["host_ip"] == "127.0.0.1" and ports[0]["published"] == "0"
            else:
                assert not ports

    def start(*services):
        compose("up", "--detach", "--no-build", "--pull", "never", *services)
        for service in services:
            cid = compose("ps", "--quiet", service)
            info = json.loads(docker("inspect", cid))[0]
            assert info["Image"] == image_id and info["Config"]["Labels"][project_label] == project
            host = info["HostConfig"]
            assert host["ReadonlyRootfs"] and host["CapDrop"] == ["ALL"]
            assert "no-new-privileges:true" in host["SecurityOpt"] and host["PidsLimit"] == 128
            assert host["Memory"] == 384 * 1024 * 1024 and host["NanoCpus"] == 1_000_000_000
            mounts = {m["Destination"]: m for m in info["Mounts"]}
            assert not mounts["/source"]["RW"] and not mounts[settings]["RW"]
            assert info["Config"]["User"] == runtime_user
            if previews:
                for dst, src in {**private, "/source/.gallerygo": source / ".gallerygo"}.items():
                    assert mounts[dst]["Source"] == str(src) and mounts[dst]["RW"]
            else:
                assert mounts["/data"]["Name"] == volumes["metadata"] and mounts["/cache"]["Name"] == volumes["variants"]
            if service == "app":
                (binding,) = info["NetworkSettings"]["Ports"]["8080/tcp"]
                assert binding["HostIp"] == "127.0.0.1"
                proxy.backend_port = int(binding["HostPort"])
            else:
                assert not host["PortBindings"]
        deadline = time.monotonic() + 20
        for service in reversed(services):
            flags = ["--worker"] if service == "worker" else []
            while True:
                try:
                    state = json.loads(compose("exec", "-T", service, "gallerygo", "healthcheck", *flags,
                                               "--config", settings))
                    break
                except RuntimeError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.25)
            assert state == {"status": "ok", "database": "ok", "worker": "ok", "sources": "ok"}, state
        flags = ["--image-storage"] if previews else []
        doctor = json.loads(compose("exec", "-T", "app", "gallerygo", "doctor", *flags, "--config", settings))
        assert doctor["schema"] == doctor["database"] == "ok"
        if previews:
            assert doctor["image_storage"] == [{"root_name": "photos", "state": "observed"}]

    configure(config)
    thread = threading.Thread(target=proxy.serve_forever, daemon=True)
    thread.start()
    try:
        cli = ["run", "--rm", "-T", "--pull", "never", "--no-deps", "app"]
        if previews and embedded:
            empty = config.parent / "unprepared"
            empty.mkdir(mode=0o700)
            def refuse(path, reason):
                env["GALLERYGO_SOURCE"] = str(path)
                try:
                    compose(*cli, "doctor", "--config", settings)
                except RuntimeError as error:
                    assert "Preview preflight:" in str(error) and reason in str(error), error
                else:
                    raise AssertionError("Unsafe preview bind accepted")
                finally:
                    env["GALLERYGO_SOURCE"] = str(source)

            refuse(empty, ".gallerygo")
            assert not list(empty.iterdir())
            (empty / ".gallerygo").symlink_to(source / ".gallerygo")
            refuse(empty, ".gallerygo")
            refuse(empty / "missing", "canonical")
            assert not (empty / "missing").exists()
        compose(*cli, "migrate", "--config", settings)
        password = secrets.token_urlsafe(32)
        compose(*cli, "bootstrap-admin", "--config", settings, "--username", "owner", "--password-stdin",
                input=password + "\n")
        services = ("app",) if embedded else ("app", "worker")
        start(*services)
        if not previews:
            check_proxy_cli(proxy, origin, certificate)
        api = API(origin, certificate)
        api.request("GET", "/albums", status=401)
        user, _ = api.request("POST", "/auth/login", {"username": "owner", "password": password})
        library, _ = api.request("POST", "/admin/libraries", {"name": "Compose fixture"}, status=201)
        registration, _ = api.request("POST", "/admin/sources", {
            "library_id": library["id"], "root_name": "photos" if previews else "fixture", "minimum_files": 2,
        }, status=201)
        api.scan(registration["id"])
        albums, _ = api.request("GET", "/albums")
        (album,) = albums["items"]
        path = f"/albums/{album['id']}/media"
        media, _ = api.request("GET", path)
        assert {item["file_name"] for item in media["items"]} == {"first.png", "oriented.jpg"}
        urls = []
        if previews:
            identities = {item["file_name"]: (item["id"], item["revision"]) for item in media["items"]}
            urls = check_previews(api, API(origin, certificate), identities, expected_count=4)
            gallery = source / ".gallerygo"
            assert not list((gallery / "tmp").iterdir())
            published = list((gallery / "variants").rglob("*.webp"))
            assert len(published) == 4 and not list(private["/cache"].rglob("*.webp"))
            saved = sorted(file.read_bytes() for file in published)
            if collections:
                def recreate():
                    previous = compose("ps", "--quiet", "app")
                    compose("down")
                    start(*services)
                    assert compose("ps", "--quiet", "app") != previous

                collection_restart(api, library, album["id"], origin, certificate, embedded, recreate)
                assert api.request("GET", path)[0] == media
                assert not list((gallery / "tmp").iterdir())
                assert saved == sorted(file.read_bytes() for file in (gallery / "variants").rglob("*.webp"))
            assert saved == sorted(api.request("GET", url, raw=True)[0] for url in urls)
        else:
            compose("down")  # Recreate both processes, preserving only this project's named volumes.
            standalone = config.with_name("worker.yaml")
            options = json.loads(config.read_text())
            options["worker"].update(embedded=False, required=True)
            standalone.write_text(json.dumps(options))
            standalone.chmod(0o444)
            configure(standalone)
            start("app", "worker")
            assert api.request("GET", "/auth/me")[0] == user
            assert api.request("GET", path)[0] == media
            api.scan(registration["id"])
            assert api.request("GET", path)[0] == media
        photo = next(item for item in media["items"] if item["file_name"] == "first.png")
        original = f"/media/{photo['id']}/original"
        request_range = {"Range": "bytes=0-3"}
        part, headers = api.request("GET", original, status=206, headers=request_range, raw=True)
        assert part == png(12, 7)[:4] and headers["Content-Type"] == "image/png"
        api.request("POST", "/auth/logout", status=204)
        api.request("GET", path, status=401)
        for content in [original, *urls]:
            _, denied = api.request("GET", content, status=401, headers=request_range)
            assert "ETag" not in denied and "Content-Range" not in denied
    finally:
        proxy.shutdown()
        thread.join(timeout=5)
        compose("down")
        for key, volume in volumes.items():
            if not docker("volume", "ls", "--quiet", "--filter", f"name=^{volume}$"):
                continue
            info = json.loads(docker("volume", "inspect", volume))[0]
            labels = info["Labels"] or {}
            if (info["Name"] != volume or info["Driver"] != "local" or labels.get(project_label) != project
                    or labels.get("com.docker.compose.volume") != key):
                raise RuntimeError("Refusing to remove an unowned Compose volume")
            docker("volume", "rm", volume)


def default_user_previews(image, directory, embedded, upgrade_from=None, gallery_upgrade=False):
    # Use a fresh local volume, never a caller-supplied source or a host chown.
    image = docker("image", "inspect", "--format", "{{.Id}}", image)
    assert docker("image", "inspect", "--format", "{{.Config.User}}", image) == "65532:65532"
    token = uuid.uuid4().hex
    label = "org.gallerygo.preview-fixture"
    volume = f"gallerygo-previews-{token}"

    def verify():
        # A stopped --rm container may still be listed during teardown. Never
        # reuse or remove its volume until all references are gone.
        deadline = time.monotonic() + 5
        while True:
            info = json.loads(docker("volume", "inspect", volume))[0]
            if (info["Name"] != volume or info["Driver"] != "local" or info["Options"] or
                    (info["Labels"] or {}).get(label) != token):
                raise RuntimeError("Not a test-owned local source volume")
            if not docker("ps", "-aq", "--filter", f"volume={volume}"):
                return
            if time.monotonic() >= deadline:
                raise RuntimeError("Test source volume is still in use")
            time.sleep(0.1)

    def offline(script, seed=None):
        verify()
        mount = f"type=volume,src={volume},dst=/data"
        # Only the empty volume gets the image's /data ownership on first use.
        extra = ["--mount", f"type=bind,src={seed},dst=/seed,readonly"] if seed else []
        if not seed:
            mount += ",readonly,volume-nocopy"
        return docker("run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop", "ALL",
                      "--security-opt", "no-new-privileges:true", "--pids-limit", "32", "--memory", "128m",
                      "--cpus", "1", "--mount", mount, *extra, "--entrypoint", "/bin/sh", image, "-ec",
                      "cd /data; " + script)

    seed = directory / "seed"
    seed.mkdir()
    inputs = {"first.png": png(12, 7), "oriented.jpg": oriented_jpeg()}
    for name, data in inputs.items():
        (seed / name).write_bytes(data)
        (seed / name).chmod(0o444)
    seed.chmod(0o755)
    snapshot = """
        test "$(stat -c %u:%g:%a .gallerygo)" = 65532:65532:500
        for dir in .gallerygo/tmp .gallerygo/variants; do
            test "$(stat -c %u:%g:%a "$dir")" = 65532:65532:700
        done
        test -z "$(ls -A .gallerygo/tmp)"
        stat -c '%n %i %u %g %a %h %s %y' . Album .mounted Album/*
        sha256sum .mounted Album/*
    """
    docker("volume", "create", "--driver", "local", "--label", f"{label}={token}", volume)
    try:
        offline("""
            test "$(id -u):$(id -g)" = 65532:65532
            test -z "$(ls -A)"
            umask 077
            mkdir Album .gallerygo .gallerygo/tmp .gallerygo/variants
            cp /seed/first.png /seed/oriented.jpg Album/
            echo fixture > .mounted
            chmod 0444 .mounted Album/*
            chmod 0555 Album .
            chmod 0500 .gallerygo
        """, seed)
        before = offline(snapshot)
        served = run(image, directory, embedded, previews=True, browser=None, volume=volume,
                     inputs=inputs, upgrade_from=upgrade_from, gallery_upgrade=gallery_upgrade)
        assert offline(snapshot) == before, "Source metadata or original bytes changed"
        files = offline("find . -not -type d -print").splitlines()
        variants = [f for f in files if f.startswith("./.gallerygo/variants/") and f.endswith(".webp")]
        assert len(variants) == 4 and set(files) - set(variants) == {
            "./.mounted", "./Album/first.png", "./Album/oriented.jpg"}, files
        hashes = offline("find .gallerygo/variants -type f -name '*.webp' -exec sha256sum {} +")
        assert sorted(line.split()[0] for line in hashes.splitlines()) == served
    finally:
        verify()
        docker("volume", "rm", volume)
    mode = "embedded" if embedded else "standalone"
    print(f"PASS ({mode}): default 65532:65532, read-only volume, four protected WebPs and unchanged originals")


def prepare_bind_source(source, embedded, previews, browser, upgrade_from, compose, collections):
    pages = browser == "--browser-pages"
    mixed = browser == "--browser-mixed"
    scans = browser == "--browser-scans"
    folder = "Summer 旅行 %_&+" if collections else "Album"
    album = source if pages or scans or upgrade_from else source / folder
    marker, gallery = source / ".mounted", source / ".gallerygo"
    album.mkdir(parents=True)
    marker.write_bytes(b"isolated container source marker")
    inputs = {"first.png": png(12, 7), "second.png": png(13, 7),
              "animation.gif": animated_gif(), "animation.apng": animated_png(), "animation.webp": animated_webp()}
    mounts = ["--mount", f"type=bind,src={source},dst=/source,readonly"]
    if previews:
        if not os.getuid() or "," in str(source):
            raise SystemExit("preview check requires a non-root user and a local mount path without commas")
        if scans:
            inputs = {"Album/first.png": png(12, 7), "Sibling/oriented.jpg": oriented_jpeg()}
        elif pages:
            inputs = {f"Album {i:02d}/photo.png": png(i + 10, 7) for i in range(1, 31)}
            inputs["Album 31/oriented.jpg"] = oriented_jpeg()
        else:
            if browser:
                inputs = {"first.png": png(480, 240)}
                if mixed:
                    inputs["broken.jpg"] = b"not a JPEG"
                    inputs["unsupported.tiff"] = bytes.fromhex("49492b00080000000000000000000000")
            inputs["oriented.jpg"] = oriented_jpeg()
        gallery.mkdir(mode=0o700)
        for child in ("tmp", "variants"):
            (gallery / child).mkdir(mode=0o700)
        if browser == "--browser-storage" or (embedded and not browser and not compose):
            (gallery / "tmp").chmod(0o500)  # The browser failure drill leaves this unwritable.
        gallery.chmod(0o500)
        mounts += ["--mount", f"type=bind,src={gallery},dst=/source/.gallerygo"]
    if compose:
        inputs = {"first.png": png(12, 7), "oriented.jpg": oriented_jpeg()}
    if upgrade_from:
        (source / "Album").mkdir()
        (source / "Held").mkdir()
        inputs = {"Album/first.png": png(12, 7), "Album/linked.png": png(13, 7), "Held/only.png": png(14, 7)}
    for name, data in inputs.items():
        if pages or scans:
            (album / name).parent.mkdir()
        (album / name).write_bytes(data)
        (album / name).chmod(0o444)
        if pages:
            (album / name).parent.chmod(0o555)
    if upgrade_from:
        # The host owns this disposable tree. Both servers mount it read-only.
        private = gallery / "variants"
        private.mkdir(parents=True)
        os.link(source / "Album/linked.png", private / "fixture.png")
        os.link(source / "Held/only.png", private / "held.png")
        (source / "Album").chmod(0o555)
        (source / "Held").chmod(0o755)  # The host adds one new fixture after the first rescan.
    before = {name: (album / name).stat() for name in inputs}
    marker.chmod(0o444)
    album.chmod(0o555)
    source.chmod(0o555)
    return inputs, before, mounts, album, marker, gallery


def generate_tls(certificate, key):
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                    "-nodes", "-keyout", str(key), "-out", str(certificate), "-days", "1",
                    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
                   check=True, capture_output=True, timeout=30)


def nginx_browser(image, directory, embedded):
    if os.getuid() == 0 or "," in str(directory):
        raise SystemExit("require a non-root user and an unambiguous fixture directory")
    certificate, key = directory / "tls.pem", directory / "tls.key"
    generate_tls(certificate, key)
    key.chmod(0o400)
    config = Path(__file__).resolve().parents[2] / "deploy" / "nginx.conf"
    # Start the proxy first so base_url can use Docker's allocated TLS port.
    # Only this run's backend shares its network namespace; no HTTP port is published.
    proxy = docker(
        "run", "--detach", "--rm", "--pull=never", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true", "--user", f"{os.getuid()}:{os.getgid()}",
        "--pids-limit", "16", "--memory", "64m", "--cpus", "1", "--tmpfs", "/tmp:noexec,nosuid,size=8m",
        "--mount", f"type=bind,src={config},dst=/etc/nginx/nginx.conf,readonly",
        "--mount", f"type=bind,src={certificate},dst=/etc/nginx/gallerygo.crt,readonly",
        "--mount", f"type=bind,src={key},dst=/etc/nginx/gallerygo.key,readonly",
        "--publish", "127.0.0.1::8443", "--entrypoint", "nginx",
        "nginx@sha256:0e52bd054126cdc040b1276c0af347aeb02a41b9cfe305d6094767ac30e97949", "-g", "daemon off;",
    )
    try:
        info = json.loads(docker("inspect", proxy))[0]
        assert info["HostConfig"]["ReadonlyRootfs"] and info["HostConfig"]["CapDrop"] == ["ALL"]
        assert {m["Destination"] for m in info["Mounts"] if m["Type"] == "bind"} == {
            "/etc/nginx/nginx.conf", "/etc/nginx/gallerygo.crt", "/etc/nginx/gallerygo.key"}
        assert not any(m["RW"] for m in info["Mounts"] if m["Type"] == "bind")
        ports = {k: v for k, v in info["NetworkSettings"]["Ports"].items() if v}
        assert list(ports) == ["8443/tcp"] and len(ports["8443/tcp"]) == 1
        binding = ports["8443/tcp"][0]
        assert binding["HostIp"] == "127.0.0.1"
        origin = f"https://127.0.0.1:{int(binding['HostPort'])}"
        run(image, directory, embedded, previews=True, browser="--browser", nginx=(proxy, origin))
    finally:
        docker("stop", "--time", "10", proxy)


def run(image, directory, embedded, previews, browser, recovery=False, upgrade_from=None, compose=False,
        volume=None, inputs=None, nginx=None, collections=False, gallery_upgrade=False):
    source = directory / "source"
    if volume:
        uid, gid = 65532, 65532
        user = []  # Exercise the shipping image's USER without an override.
        mounts = preview_mounts(volume)
    else:
        uid, gid = (os.getuid(), os.getgid()) if previews else (65532, 65532)
        user = ["--user", f"{uid}:{gid}"]
        inputs, before, mounts, album, marker, gallery = prepare_bind_source(
            source, embedded, previews, browser, upgrade_from, compose, collections)
    certificate, key = directory / "tls.pem", directory / "tls.key"
    proxy = None
    if nginx:
        proxy_id, origin = nginx
        network = ["--network", f"container:{proxy_id}"]
    else:
        generate_tls(certificate, key)
        proxy = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
        proxy.daemon_threads = True
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificate, key)
        proxy.socket = context.wrap_socket(proxy.socket, server_side=True)
        origin = f"https://127.0.0.1:{proxy.server_port}"
        network = ["--publish", "127.0.0.1::8080"]
    config = directory / "config.yaml"
    if compose and previews:
        template = Path(__file__).resolve().parents[2] / "deploy" / "config.previews.example.yaml"
        text = template.read_text().replace("https://localhost:8443", origin)
        assert "embedded: true" in text
        if not embedded:
            text = text.replace("embedded: true", "embedded: false")
        config.write_text(text)
    else:
        config.write_text(json.dumps({
            "listen": "127.0.0.1:8080" if nginx else "0.0.0.0:8080",
            "base_url": origin, "database": "/data/gallerygo.db",
            "cache_root": "/cache", "web_root": "/app/web",
            "sources": [{"name": "fixture", "root": "/source", "marker": ".mounted"}],
            "worker": {"embedded": embedded, "concurrency": 1, "poll": "100ms", "max_attempts": 2,
                       "retry_base": "100ms", "retry_max": "200ms"},
            "scheduler": {"enabled": False},
            "scanner": {"generate_previews": previews, "max_files": 32},
        }))
    config.chmod(0o444)  # Explicit read-only bind; no credentials are stored here.
    container, thread = None, None
    try:
        if recovery or upgrade_from or compose:
            if compose:
                compose_drill(image, source, config, proxy, origin, certificate, previews, embedded, collections)
            else:
                result = recovery_drill(image, source, config, proxy, origin, certificate, upgrade_from, volume,
                                        gallery_upgrade=gallery_upgrade)
                if volume:
                    return result  # The volume owner verifies stored hashes and original metadata offline.
            for name, expected in inputs.items():
                assert (album / name).read_bytes() == expected
                after = (album / name).stat()
                for field in ("st_ino", "st_mode", "st_size", "st_mtime_ns", "st_nlink"):
                    assert getattr(before[name], field) == getattr(after, field)
            if compose and previews:
                mode = "embedded" if embedded else "standalone"
                print(f"PASS: Compose {mode} worker, source-local JPEG/PNG previews, protected reads and logout")
            elif compose:
                print("PASS: Compose bootstrap, embedded and standalone scans, retained session and media, logout")
            elif upgrade_from:
                for private, original in (("fixture.png", "Album/linked.png"), ("held.png", "Held/only.png")):
                    assert (gallery / "variants" / private).stat().st_ino == before[original].st_ino
                print("PASS: isolated upgrade, hidden old index, retained rating, safe rescan, hard-link denial, "
                      "legacy cookie replacement and logout")
            else:
                print("PASS: named-volume restart, isolated offline restore, old-session denial and retained rating")
            return
        container = docker(
            "run", "--detach", "--rm", "--pull=never", "--read-only", *user,
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
            "--pids-limit", "128", "--memory", "512m", "--cpus", "2",
            "--tmpfs", f"/data:uid={uid},gid={gid},mode=0700",
            "--tmpfs", f"/cache:uid={uid},gid={gid},mode=0700",
            "--tmpfs", "/tmp:noexec,nosuid,size=64m",
            *mounts,
            "--mount", f"type=bind,src={config},dst=/app/config/integration.yaml,readonly",
            *network, "--entrypoint", "/bin/sh", image, "-ec",
            "gallerygo migrate --config /app/config/integration.yaml && "
            "exec gallerygo serve --config /app/config/integration.yaml",
        )
        info = json.loads(docker("inspect", container))[0]
        assert info["Config"]["User"] == f"{uid}:{gid}"
        if previews:
            assert any(m["Destination"] == "/source/.gallerygo" and m["RW"] for m in info["Mounts"])
        assert info["HostConfig"]["ReadonlyRootfs"] is True
        assert info["HostConfig"]["CapDrop"] == ["ALL"]
        assert any(mount["Destination"] == "/source" and mount["RW"] is False for mount in info["Mounts"])
        if volume:
            mounted = {m["Destination"]: m for m in info["Mounts"]}
            for path in ("/source", "/source/.gallerygo"):
                assert mounted[path]["Type"] == "volume" and mounted[path]["Name"] == volume
            assert docker("exec", container, "/bin/sh", "-ec", 'echo "$(id -u):$(id -g)"') == "65532:65532"
        api = API(origin, certificate)
        if proxy:
            proxy.backend_port = int(info["NetworkSettings"]["Ports"]["8080/tcp"][0]["HostPort"])
            probe = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        else:
            assert info["HostConfig"]["NetworkMode"] == f"container:{proxy_id}"
        live_deadline = time.monotonic() + 30
        while True:
            try:
                if proxy:
                    with probe.open(f"http://127.0.0.1:{proxy.backend_port}/api/v2/health/live", timeout=2) as response:
                        assert response.status == 200
                else:
                    assert api.request("GET", "/health/live")[0] == {"status": "ok"}
                break
            except (OSError, urllib.error.URLError, AssertionError):
                if time.monotonic() >= live_deadline:
                    raise
                time.sleep(0.1)
        if not embedded:
            docker("exec", "--detach", container, "/bin/sh", "-ec",
                   "umask 077; exec gallerygo worker --config /app/config/integration.yaml >/tmp/worker.log 2>&1")
        if proxy:
            thread = threading.Thread(target=proxy.serve_forever, daemon=True)
            thread.start()
        else:
            check_proxy_cli(None, origin, certificate)
        deadline = time.monotonic() + 30
        while True:
            try:
                ready, _ = api.request("GET", "/health/ready")
                assert ready == {"status": "ok", "database": "ok", "worker": "ok", "sources": "ok"}
                break
            except (OSError, urllib.error.URLError, AssertionError):
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.1)
        secret = secrets.token_urlsafe(32)
        docker("exec", "-i", container, "gallerygo", "bootstrap-admin", "--config",
               "/app/config/integration.yaml", "--username", "owner", "--password-stdin", input=secret + "\n")
        if browser:
            pages = browser == "--browser-pages"
            mixed = browser == "--browser-mixed"
            omit_confirmation = browser == "--browser" and proxy is not None
            if omit_confirmation:
                proxy.omit_logout_confirmation = True
            fixture = {"origin": origin, "password": secret, "certificate": certificate.read_text(),
                       "omitLogoutConfirmation": omit_confirmation,
                       "mixed": mixed, "pages": pages, "storageFailure": browser == "--browser-storage",
                       "fixtureRoot": str(directory.resolve()),
                       "device": "Desktop Chrome" if embedded else "Pixel 7"}
            def drive_browser(**phase):
                subprocess.run(["node", str(Path(__file__).with_name("container-previews.mjs"))],
                               input=json.dumps({**fixture, **phase}), text=True, timeout=100, check=True)

            if browser == "--browser-scans":
                drive_browser(scanPhase="full")
                assert len(list((gallery / "variants").rglob("*.webp"))) == 4
                # Only the host adds files to these two disposable folders. The bind stays read-only.
                for name, width in (("Album/inside.png", 17), ("Sibling/outside.png", 23)):
                    path = source / name
                    inputs[name] = png(width, 9)
                    with path.open("xb") as file:
                        file.write(inputs[name])
                    path.chmod(0o444)
                    before[name] = path.stat()
                drive_browser(scanPhase="update")
            else:
                drive_browser()
            if omit_confirmation:
                assert not proxy.omit_logout_confirmation, "Expected the proxy to omit one logout confirmation"
            assert not list((gallery / "tmp").iterdir())
            if browser == "--browser-storage":
                assert not list((gallery / "variants").iterdir())
            else:
                expected_count = 4 if mixed else 2 * len(inputs)
                assert len(list((gallery / "variants").rglob("*.webp"))) == expected_count
            for name, expected in inputs.items():
                after = (album / name).stat()
                for field in ("st_ino", "st_mode", "st_size", "st_mtime_ns"):
                    assert getattr(before[name], field) == getattr(after, field)
                assert (album / name).read_bytes() == expected
            return
        api.request("POST", "/auth/login", {"username": "owner", "password": secret})
        api.refresh_csrf()
        library, _ = api.request("POST", "/admin/libraries", {"name": "Isolated container ingestion"}, status=201)
        registration, _ = api.request("POST", "/admin/sources", {
            "library_id": library["id"], "root_name": "fixture", "minimum_files": 2,
        }, status=201)
        initial = api.scan(registration["id"])
        assert initial["attempts"] == 1 and initial["succeeded"] == 3 * len(inputs) and initial["total_known"] is True, initial
        if previews and embedded and not volume:
            deadline = time.monotonic() + 20
            while True:
                failed, _ = api.request("GET", "/admin/jobs?status=failed")
                rejected = [j for j in failed["items"] if j["kind"] == "variant_still"]
                if len(rejected) == 6:
                    break
                assert time.monotonic() < deadline, "Missing storage failure diagnostics"
                time.sleep(0.15)
            assert all(j["error_code"] == "IO_ERROR" for j in rejected), rejected
            assert not list((gallery / "variants").iterdir()) and not list((gallery / "tmp").iterdir())
            (gallery / "tmp").chmod(0o700)
            api.scan(registration["id"])
        albums, _ = api.request("GET", "/albums")
        assert len(albums["items"]) == 1, albums
        album_id = albums["items"][0]["id"]
        media, _ = api.request("GET", f"/albums/{album_id}/media")
        assert len(media["items"]) == len(inputs), media
        identities = {item["file_name"]: (item["id"], item["revision"]) for item in media["items"]}
        if volume:
            assert identities.keys() == inputs.keys()
            doctor = json.loads(docker("exec", container, "gallerygo", "doctor", "--image-storage",
                                       "--config", "/app/config/integration.yaml"))
            assert doctor["image_storage"] == [{"root_name": "fixture", "state": "observed"}]
            urls = check_previews(api, API(origin, certificate), identities, expected_count=4)
            hashes = sorted(hashlib.sha256(api.request("GET", url, raw=True)[0]).hexdigest() for url in urls)
            for name, (media_id, _) in identities.items():
                assert api.request("GET", f"/media/{media_id}/original", raw=True)[0] == inputs[name]
            api.request("POST", "/auth/logout", status=204)
            for url in urls:
                _, denied = api.request("GET", url, status=401, headers={"Range": "bytes=0-3"})
                assert "ETag" not in denied and "Content-Range" not in denied
            return hashes
        assert {item["width"] for item in media["items"]} == {1, 3, 12, 13}
        animation = next(item for item in media["items"] if item["file_name"] == "animation.gif")
        assert (animation["width"], animation["height"], animation["animated"], animation["frame_count"],
                animation["duration_ms"], animation["loop_count"]) == (1, 1, True, 2, 300, 3), animation
        detail, _ = api.request("GET", "/media/" + animation["id"])
        assert detail == animation, (detail, animation)
        apng = next(item for item in media["items"] if item["file_name"] == "animation.apng")
        assert (apng["animated"], apng["frame_count"], apng["loop_count"], apng["duration_ms"], apng["orientation"],
                apng["capture_at"]) == (True, 2, 2, 300, 6, "2026-11-05T04:34:56.123Z"), apng
        detail, _ = api.request("GET", "/media/" + apng["id"])
        assert detail == apng, (detail, apng)
        webp = next(item for item in media["items"] if item["file_name"] == "animation.webp")
        assert (webp["width"], webp["height"], webp["animated"], webp["frame_count"], webp["loop_count"],
                webp["duration_ms"], webp["orientation"], webp["capture_at"]) == (3, 2, True, 2, 2, 200, 6, "2026-11-05T04:34:56.123Z"), webp
        detail, _ = api.request("GET", "/media/" + webp["id"])
        assert detail == webp, (detail, webp)
        for item in media["items"]:
            if item["file_name"].endswith(".png"):
                assert (item["animated"], item["frame_count"], item["loop_count"], item["duration_ms"]) == (False, 1, 1, None), item
        anonymous = API(origin, certificate)
        anonymous.request("GET", f"/media/{next(iter(identities.values()))[0]}/original", status=401)
        if previews:
            urls = check_previews(api, anonymous, identities)
        for name, (media_id, _revision) in identities.items():
            original, headers = api.request("GET", f"/media/{media_id}/original", raw=True)
            expected_mime = "image/gif" if name.endswith(".gif") else "image/webp" if name.endswith(".webp") else "image/png"
            if name.endswith(".jpg"):
                expected_mime = "image/jpeg"
            assert original == inputs[name] and headers["Content-Type"] == expected_mime
            part, headers = api.request("GET", f"/media/{media_id}/original", status=206,
                                        headers={"Range": "bytes=0-3"}, raw=True)
            assert part == inputs[name][:4] and headers["Content-Range"] == f"bytes 0-3/{len(inputs[name])}"
        api.scan(registration["id"], "incremental")
        media, _ = api.request("GET", f"/albums/{album_id}/media")
        assert {item["file_name"]: (item["id"], item["revision"]) for item in media["items"]} == identities
        assert next(item for item in media["items"] if item["id"] == animation["id"]) == animation
        assert next(item for item in media["items"] if item["id"] == apng["id"]) == apng
        assert next(item for item in media["items"] if item["id"] == webp["id"]) == webp
        source.chmod(0o755)
        album.rename(source / "Renamed")
        source.chmod(0o555)
        api.scan(registration["id"])
        albums, _ = api.request("GET", "/albums")
        assert len(albums["items"]) == 1 and albums["items"][0]["id"] == album_id, albums
        media, _ = api.request("GET", f"/albums/{album_id}/media")
        assert {item["file_name"]: (item["id"], item["revision"]) for item in media["items"]} == identities
        assert next(item for item in media["items"] if item["id"] == animation["id"]) == animation
        assert next(item for item in media["items"] if item["id"] == apng["id"]) == apng
        assert next(item for item in media["items"] if item["id"] == webp["id"]) == webp
        healthy, _ = api.request("GET", "/admin/sources/" + registration["id"])
        source.chmod(0o755)
        marker.unlink()
        source.chmod(0o555)
        failed = api.scan(registration["id"], expected="dead")
        assert failed["attempts"] == 2 and failed["failed"] == 2, failed
        unavailable, _ = api.request("GET", "/admin/sources/" + registration["id"])
        assert unavailable["state"] == "unavailable" and unavailable["scan_generation"] == healthy["scan_generation"]
        media, _ = api.request("GET", f"/albums/{album_id}/media")
        assert {item["file_name"]: (item["id"], item["revision"]) for item in media["items"]} == identities
        assert next(item for item in media["items"] if item["id"] == animation["id"]) == animation
        assert next(item for item in media["items"] if item["id"] == apng["id"]) == apng
        assert next(item for item in media["items"] if item["id"] == webp["id"]) == webp
        api.request("GET", f"/media/{next(iter(identities.values()))[0]}/original", status=503)
        ready, _ = api.request("GET", "/health/ready")
        if previews:
            _, denied = api.request("HEAD", urls[0], status=503, raw=True)
            assert "ETag" not in denied
        assert ready["status"] == "degraded" and ready["worker"] == "ok", ready
        assert not marker.exists(), "Container recreated a missing source marker"
        source.chmod(0o755)
        marker.write_bytes(b"restored isolated fixture marker")
        marker.chmod(0o444)
        source.chmod(0o555)
        api.scan(registration["id"])
        media, _ = api.request("GET", f"/albums/{album_id}/media")
        assert {item["file_name"]: (item["id"], item["revision"]) for item in media["items"]} == identities
        assert next(item for item in media["items"] if item["id"] == animation["id"]) == animation
        assert next(item for item in media["items"] if item["id"] == apng["id"]) == apng
        assert next(item for item in media["items"] if item["id"] == webp["id"]) == webp
        if previews:
            assert check_previews(api, anonymous, identities) == urls
            assert not list((gallery / "tmp").iterdir())
            assert len(list((gallery / "variants").rglob("*.webp"))) == 6
        for name, expected in inputs.items():
            after = (source / "Renamed" / name).stat()
            for field in ("st_ino", "st_mode", "st_size", "st_mtime_ns"):
                assert getattr(before[name], field) == getattr(after, field)
            assert hashlib.sha256((source / "Renamed" / name).read_bytes()).digest() == hashlib.sha256(expected).digest()
        denied = subprocess.run(["docker", "exec", container, "/bin/sh", "-ec",
                                 "touch /source/must-not-be-created"], capture_output=True, timeout=10, check=False)
        assert denied.returncode != 0 and not (source / "must-not-be-created").exists(), "Source mount was writable"
        doctor = json.loads(docker("exec", container, "gallerygo", "doctor", "--config", "/app/config/integration.yaml"))
        assert doctor["database"] == "ok" and doctor["schema"] == "ok"
        for options in [(), ("--worker",)]:
            state = json.loads(docker("exec", container, "gallerygo", "healthcheck", *options,
                                      "--config", "/app/config/integration.yaml"))
            assert state == {"status": "ok", "database": "ok", "worker": "ok", "sources": "ok"}
        mode = "embedded" if embedded else "standalone"
        if previews:
            print(f"PASS ({mode}): scan-driven JPEG/PNG previews, private HTTP, repeat scan and recovery")
        print(f"PASS ({mode}): rootless/read-only PNG/GIF/APNG/WebP ingestion, EXIF/UTC/direct plays, "
              "SQLite plans, private originals/Range, stable IDs/metadata, outage recovery, source write denial and probes")
    except BaseException:
        if container:
            print(docker("logs", container), file=sys.stderr)
        raise
    finally:
        if thread:
            proxy.shutdown()
            thread.join(timeout=5)
        if proxy:
            proxy.server_close()
        if container:
            # Only this run's ID is stopped; no Compose volume or existing data is used.
            docker("stop", "--time", "10", container)
        if not volume:
            for path in source.rglob("*"):
                if path.is_dir():
                    path.chmod(0o755)
            source.chmod(0o755)


def main():
    image = sys.argv[1] if len(sys.argv) > 1 else "gallerygo:local"
    options = sys.argv[2:]
    upgrades = ("--upgrade-from", "--upgrade-previews-from", "--upgrade-gallery-from")
    upgrade = options[1] if len(options) == 2 and options[0] in upgrades else None
    browser_modes = (["--browser"], ["--browser-mixed"], ["--browser-storage"], ["--browser-pages"],
                     ["--browser-scans"], ["--browser-nginx"])
    compose_modes = (["--compose-previews"], ["--compose-collections"])
    modes = ([], ["--previews"], ["--default-user-previews"], *browser_modes, ["--recovery"],
             ["--compose"], *compose_modes)
    if image.startswith("-") or (options not in modes and (not upgrade or upgrade.startswith("-"))):
        raise SystemExit("usage: docker_ingest.py [local-image [--previews | --default-user-previews | --browser | --browser-mixed | "
                         "--browser-storage | --browser-pages | --browser-scans | --browser-nginx | --compose | --compose-previews | --recovery | "
                         "--compose-collections | --upgrade-from old-image | "
                         "--upgrade-previews-from old-image | --upgrade-gallery-from milestone-image]]")
    if options in (["--recovery"], ["--compose"]) or upgrade:
        with tempfile.TemporaryDirectory(prefix="gallerygo-container-check-") as temporary:
            if "," in temporary or not __debug__:
                raise SystemExit("require an unambiguous mount path and enabled verification assertions")
            if options[0] == "--upgrade-gallery-from":
                default_user_previews(image, Path(temporary), embedded=True, upgrade_from=upgrade, gallery_upgrade=True)
                print("PASS: gallery upgrade retained private collections, history and previews without rescanning; "
                      "search and preview access followed grant revocation")
                return
            if options[0] == "--upgrade-previews-from":
                default_user_previews(image, Path(temporary), embedded=True, upgrade_from=upgrade)
                print("PASS: upgrade withheld old preview URLs until full rescan, unchanged WebPs and rating")
                return
            run(image, Path(temporary), embedded=True, previews=False, browser=False,
                recovery=options == ["--recovery"], upgrade_from=upgrade, compose=options == ["--compose"])
        return
    for embedded in (True, False):
        with tempfile.TemporaryDirectory(prefix="gallerygo-container-ingest-") as temporary:
            if options == ["--default-user-previews"]:
                if "," in temporary or not __debug__:
                    raise SystemExit("require an unambiguous mount path and enabled verification assertions")
                default_user_previews(image, Path(temporary), embedded)
                continue
            browser = options[0] if options in browser_modes else None
            if (options in compose_modes or browser) and not __debug__:
                raise SystemExit("require enabled verification assertions")
            if browser == "--browser-nginx":
                nginx_browser(image, Path(temporary), embedded)
                continue
            run(image, Path(temporary), embedded, bool(options), browser,
                compose=options in compose_modes, collections=options == ["--compose-collections"])


if __name__ == "__main__":
    main()

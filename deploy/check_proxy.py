#!/usr/bin/env python3
"""Check one operator-supplied GalleryGo HTTPS origin without real credentials."""
import http.client
import json
import re
import ssl
import sys
from urllib.parse import urlsplit


class CheckFailed(Exception):
    pass


def parse_origin(origin):
    # Accept the browser's ASCII origin, not a URL with a path or user information.
    invalid = CheckFailed("Use an HTTPS origin only, e.g. https://localhost:8443 (omit default port 443).")
    if not re.fullmatch(r"https://(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[1-9][0-9]{0,4})?", origin):
        raise invalid
    try:
        url = urlsplit(origin)
        if not url.hostname or url.port == 443:
            raise invalid
        return url
    except ValueError:
        raise invalid from None


def check_headers(headers):
    hsts = headers.get_all("Strict-Transport-Security", [])
    directives = [value.strip().lower() for value in hsts[0].split(";")] if len(hsts) == 1 else []
    extras = {"includesubdomains", "preload"}
    ages = [value for value in directives if value not in extras]
    if (len(ages) != 1 or not re.fullmatch(r"max-age=[1-9][0-9]*", ages[0])
            or len(set(directives)) != len(directives)):
        raise CheckFailed("Expected one HSTS header with a positive max-age.")
    cache = [item.strip().lower() for line in headers.get_all("Cache-Control", []) for item in line.split(",")]
    if sorted(cache) != ["no-store", "private"]:
        raise CheckFailed("Expected Cache-Control: private, no-store.")
    if "Set-Cookie" in headers:
        raise CheckFailed("Unexpected cookie on an anonymous error response.")


def check(origin, cafile):
    url = parse_origin(origin)
    context = ssl.create_default_context(cafile=cafile)

    def probe(label, expected, code, *, cookie=None, observation=None, request_origin=None):
        # No redirects, ambient proxy, cookie jar or retries. Never echo a response.
        connection = http.client.HTTPSConnection(url.hostname, url.port, timeout=5, context=context)
        try:
            if request_origin is None:
                headers = {"Cookie": cookie} if cookie else {}
                connection.request("GET", "/api/v2/auth/me", headers=headers)
            else:
                connection.request("POST", "/api/v2/auth/login", b"{}",
                                   {"Content-Type": "application/json", "Origin": request_origin})
            with connection.getresponse() as response:
                if response.status != expected:
                    raise CheckFailed(f"{label}: expected HTTP {expected}, received {response.status}.")
                check_headers(response.headers)
                if observation and response.headers.get_all("X-GalleryGo-Session-Cookie") != [observation]:
                    raise CheckFailed(f"{label}: check Cookie and X-GalleryGo-Session-Cookie forwarding.")
                data = response.read(8193)
                if len(data) > 8192 or response.headers.get_content_type() != "application/problem+json":
                    raise CheckFailed(f"{label}: expected a small GalleryGo problem response.")
                problem = json.loads(data)
                if not isinstance(problem, dict) or problem.get("code") != code or problem.get("status") != expected:
                    raise CheckFailed(f"{label}: unexpected GalleryGo error.")
        finally:
            connection.close()

    probe("Anonymous session", 401, "UNAUTHENTICATED", observation="absent")
    # Each invalid test cookie must reach the server independently and fail closed.
    probe("Session cookie", 401, "UNAUTHENTICATED", observation="conflict",
          cookie="__Host-gallerygo_session-" + "0" * 32 + "=probe")
    probe("Logout marker", 401, "UNAUTHENTICATED", observation="conflict",
          cookie="__Host-gallerygo_logout-" + "0" * 64 + "=0")
    probe("Configured Origin", 422, "VALIDATION_FAILED", request_origin=origin)
    probe("Opaque Origin", 403, "ORIGIN_REJECTED", request_origin="null")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        sys.exit("usage: python3 -I deploy/check_proxy.py HTTPS_ORIGIN [CA_PEM]")
    try:
        check(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else None)
    except CheckFailed as error:
        sys.exit(f"FAIL: {error}")
    except ssl.SSLCertVerificationError:
        sys.exit("FAIL: certificate verification failed; check the hostname and trusted CA.")
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        sys.exit("FAIL: check the CA file, HTTPS listener and upstream response.")
    print("PASS: HTTPS, HSTS, private cache headers, anonymous cookie observations and Origin checks")

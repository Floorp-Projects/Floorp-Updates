# SPDX-License-Identifier: MPL-2.0

"""Read public file bytes using TLS and an explicit redirect origin policy."""

import ssl
from collections.abc import Collection
from contextlib import contextmanager
from http.client import HTTPException, HTTPSConnection
from urllib.parse import urljoin, urlsplit

from verify_channel_publication import PublicResponse, VerificationError

REDIRECTS = frozenset((301, 302, 303, 307, 308))
MAX_REDIRECTS = 4


def https_public_reader(
    allowed_origins: Collection[str],
    *,
    ssl_context: ssl.SSLContext | None = None,
    timeout_seconds: float = 30,
):
    allowed = frozenset(allowed_origins)
    context = ssl_context or ssl.create_default_context()
    if not context.check_hostname or context.verify_mode != ssl.CERT_REQUIRED:
        raise ValueError("public TLS must verify the peer certificate and hostname")

    @contextmanager
    def open_public(url):
        for _ in range(MAX_REDIRECTS + 1):
            try:
                parsed = urlsplit(url)
                origin = f"https://{parsed.netloc}"
                host, port = parsed.hostname, parsed.port or 443
            except ValueError:
                raise VerificationError(
                    "URL must use an approved HTTPS origin"
                ) from None
            if (
                parsed.scheme != "https"
                or origin not in allowed
                or not host
                or parsed.username is not None
                or parsed.password is not None
                or parsed.fragment
            ):
                raise VerificationError("URL must use an approved HTTPS origin")
            path = parsed.path or "/"
            if parsed.query:
                path += "?" + parsed.query
            connection = HTTPSConnection(
                host, port, context=context, timeout=timeout_seconds
            )
            try:
                connection.request("GET", path, headers={"Accept-Encoding": "identity"})
                with connection.getresponse() as response:
                    if response.status in REDIRECTS:
                        location = response.getheader("Location")
                        if not location:
                            raise VerificationError(
                                "public HTTPS redirect has no Location"
                            )
                        url = urljoin(url, location)
                        continue
                    if (
                        response.getheader("Content-Encoding", "identity").lower()
                        != "identity"
                    ):
                        raise VerificationError(
                            "public HTTPS byte transfer was encoded"
                        )
                    yield PublicResponse(
                        response.status, iter(lambda: response.read1(64 * 1024), b"")
                    )
                    return
            except (HTTPException, OSError):
                raise VerificationError(
                    f"could not read public HTTPS bytes from {origin}"
                ) from None
            finally:
                connection.close()
        raise VerificationError("too many public HTTPS redirects")

    return open_public

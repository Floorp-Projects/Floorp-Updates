# SPDX-License-Identifier: MPL-2.0

import hashlib
import ssl
import subprocess
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from channel_public_https import https_public_reader
from verify_channel_publication import (
    ApprovedMar,
    DeploymentObservation,
    PublicationPlan,
    VerificationError,
    verify_channel_publication,
)


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


class HttpsPublicationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        key = Path(directory.name) / "server.key"
        certificate = Path(directory.name) / "server.pem"
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-noenc",
                "-days",
                "1",
                "-subj",
                "/CN=Updates TLS fixture/",
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-keyout",
                key,
                "-out",
                certificate,
            ],
            check=True,
            capture_output=True,
        )
        cls.routes = {}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                status, headers, body = cls.routes[self.path]
                self.send_response(status)
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certificate, key)
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(thread.join, 5)
        cls.addClassCleanup(server.shutdown)
        cls.origin = f"https://127.0.0.1:{server.server_port}"
        cls.reader = staticmethod(
            https_public_reader(
                {cls.origin}, ssl_context=ssl.create_default_context(cafile=certificate)
            )
        )

    def test_real_tls_transfer_verifies_all_signed_fixture_bytes(self):
        path = "browser/daylight/Linux/x86_64/update.xml"
        mar = b"fixture MAR bytes"
        url = self.origin + "/mar"
        xml = f'<updates><update><patch type="complete" URL="{url}" size="{len(mar)}" hashFunction="sha512" hashValue="{hashlib.sha512(mar).hexdigest()}"/></update></updates>'.encode()
        self.routes["/" + path] = (200, {}, xml)
        self.routes["/mar"] = (302, {"Location": "/immutable-asset"}, b"")
        self.routes["/immutable-asset"] = (200, {}, mar)
        plan = PublicationPlan(
            "daylight",
            7,
            "1" * 40,
            "deploy-7",
            "stage",
            self.origin,
            ("Linux/x86_64",),
            {path: sha256(xml)},
            {url: ApprovedMar("daylight", len(mar), sha256(mar))},
        )
        seen = DeploymentObservation(
            self.origin, "1" * 40, "deploy-7", "stage", "complete"
        )
        result = verify_channel_publication(plan, lambda: seen, self.reader)
        self.assertEqual(result["report"]["mars"][url]["sha256"], sha256(mar))
        self.routes["/immutable-asset"] = (200, {}, b"corrupt" + mar[7:])
        with self.assertRaisesRegex(VerificationError, "SHA-256 differs"):
            verify_channel_publication(plan, lambda: seen, self.reader)

    def test_redirects_cannot_leave_approved_https_origins(self):
        for target in ("http://127.0.0.1/asset", "https://example.invalid/asset"):
            self.routes["/bad-redirect"] = (302, {"Location": target}, b"")
            with (
                self.assertRaisesRegex(VerificationError, "approved HTTPS origin"),
                self.reader(self.origin + "/bad-redirect"),
            ):
                self.fail("redirect should be rejected")

    def test_default_tls_trust_rejects_the_disposable_fixture_certificate(self):
        reader = https_public_reader({self.origin})
        with self.assertRaises(VerificationError), reader(self.origin + "/mar"):
            self.fail("certificate was not independently trusted")

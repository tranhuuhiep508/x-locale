"""Run the packaged loc outside the checkout against a TLS 1.3-only API."""

import ssl
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread


class Bootstrap(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path != "/api/bootstrap" or self.headers.get("X-API-Key") != "test-key":
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"slug":"standalone-test","base_language":"en"}')


def smoke_test(binary: Path, work: Path) -> None:
    # Keep the executable isolated from the checkout, virtualenv and proxy settings.
    env = {"HOME": str(work), "PATH": "", "NO_PROXY": "*", "X_LOCALE_API_KEY": "test-key"}
    subprocess.run([binary, "--help"], cwd=work, env=env, check=True, timeout=30)

    # A config file also works with macOS versions of openssl that lack -addext.
    cert, key = work / "cert.pem", work / "key.pem"
    config = work / "openssl.cnf"
    config.write_text(
        "[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = ext\n"
        "[dn]\nCN = localhost\n[ext]\nsubjectAltName = IP:127.0.0.1\n"
    )
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-config", config, "-keyout", key, "-out", cert,
        ],
        check=True,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_3
    context.load_cert_chain(cert, key)
    with HTTPServer(("127.0.0.1", 0), Bootstrap) as server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"https://127.0.0.1:{server.server_port}"
            init = [binary, "init", "--yes", "--api-url", url]
            untrusted = subprocess.run(
                init, cwd=work, env=env, capture_output=True, text=True, timeout=30
            )
            output = untrusted.stdout + untrusted.stderr
            assert untrusted.returncode == 1 and "CERTIFICATE_VERIFY_FAILED" in output, output

            env["SSL_CERT_FILE"] = str(cert)
            subprocess.run(init, cwd=work, env=env, check=True, timeout=30)
            assert "project_slug: standalone-test" in (work / ".x-locale/config.yaml").read_text()
        finally:
            server.shutdown()


if __name__ == "__main__":
    with TemporaryDirectory() as directory:
        smoke_test(Path(sys.argv[1]).resolve(strict=True), Path(directory))

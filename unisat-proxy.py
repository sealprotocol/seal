#!/usr/bin/env python3
"""Read-only indexer proxy (server-side).

Two upstreams, both read-only:
  /api/unisat/<path>      -> https://open-api.unisat.io/<path>   (adds the Bearer token)
  /api/blockspace/<path>  -> https://www.blockspace.to/<path>    (adds Accept: application/json)

Only a whitelist of read-only paths is allowed. The UniSat token is never logged
and never returned to the client.
"""

import os
import re
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("SEAL_UNISAT_HOST", "127.0.0.1")
PORT = int(os.environ.get("SEAL_UNISAT_PORT", "8792"))
TOKEN = os.environ.get("UNISAT_TOKEN", "").strip()
UNISAT_UPSTREAM = "https://open-api.unisat.io/"
BLOCKSPACE_UPSTREAM = "https://www.blockspace.to/"
UNISAT_PREFIX = "/api/unisat/"
BLOCKSPACE_PREFIX = "/api/blockspace/"
TIMEOUT = float(os.environ.get("SEAL_UNISAT_TIMEOUT", "20"))

# Only these read-only indexer paths may be proxied.
UNISAT_ALLOWED = re.compile(
    r"^v1/indexer/(?:"
    r"address/[A-Za-z0-9]+/(?:inscription-data|inscription-utxo-data|balance|utxo-data|available-utxo-data)"
    r"|inscription/info/[A-Za-z0-9]+"
    r"|utxo/[A-Za-z0-9]+/[0-9]+"
    r")$"
)
BLOCKSPACE_ALLOWED = re.compile(
    r"^(?:outputs/[A-Za-z0-9]+|output/[A-Za-z0-9]+:[0-9]+)$"
)


class Handler(BaseHTTPRequestHandler):
    server_version = "seal-indexer"
    sys_version = ""

    def log_message(self, *args):
        # Silence access logs: never log paths, query strings or headers.
        return

    def _send(self, code, body):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _error(self, code, msg):
        self._send(code, ('{"error":"%s"}' % msg).encode())

    def _forward(self, target, headers):
        req = urllib.request.Request(target, method="GET")
        for key, value in headers.items():
            req.add_header(key, value)
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                self._send(resp.status, resp.read())
        except urllib.error.HTTPError as e:
            body = e.read() or b'{"error":"upstream error"}'
            self._send(e.code, body)
        except Exception:
            self._error(502, "upstream unavailable")

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path.startswith(UNISAT_PREFIX):
            if not TOKEN:
                self._error(503, "unisat token not configured")
                return
            rest = path[len(UNISAT_PREFIX):]
            if not UNISAT_ALLOWED.match(rest):
                self._error(403, "path not allowed")
                return
            target = UNISAT_UPSTREAM + rest
            if parsed.query:
                target += "?" + parsed.query
            self._forward(target, {
                "Authorization": "Bearer " + TOKEN,
                "Accept": "application/json",
                "User-Agent": "seal-indexer-proxy/1.0",
            })
        elif path.startswith(BLOCKSPACE_PREFIX):
            rest = path[len(BLOCKSPACE_PREFIX):]
            if not BLOCKSPACE_ALLOWED.match(rest):
                self._error(403, "path not allowed")
                return
            target = BLOCKSPACE_UPSTREAM + rest
            if parsed.query:
                target += "?" + parsed.query
            self._forward(target, {
                "Accept": "application/json",
                "User-Agent": "seal-indexer-proxy/1.0",
            })
        else:
            self._error(404, "not found")


def main():
    if not TOKEN:
        print("WARNING: UNISAT_TOKEN not set; /api/unisat returns 503", flush=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print("indexer proxy on %s:%d" % (HOST, PORT), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()

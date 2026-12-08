"""Konryu mixer service: GStreamer pipelines driven by a small local HTTP API.

  PUT /state    the whole desired state (events, rooms, translators, settings)
  GET /status   pipeline states and meters
  GET /health   liveness

The API is for the control plane on the same host or Docker network only; it is bound to
MIXER_BIND (default 127.0.0.1) and requires the MIXER_TOKEN bearer token when set.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import signal
import threading
from concurrent.futures import Future
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

from .pipelines import MediaServer  # noqa: E402
from .supervisor import Supervisor  # noqa: E402

log = logging.getLogger("konryu.mixer")
MAX_BODY = 1 << 20


def on_main(fn, *args):
    """Run fn on the GLib main loop and wait for its result."""
    fut: Future = Future()

    def call() -> bool:
        try:
            fut.set_result(fn(*args))
        except BaseException as e:  # noqa: BLE001 - handed back to the HTTP thread
            fut.set_exception(e)
        return False

    GLib.idle_add(call)
    return fut.result(timeout=10)


def make_handler(sup: Supervisor, token: str):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self) -> bool:
            if not token:
                return True
            got = self.headers.get("Authorization", "")
            return hmac.compare_digest(got.encode(), f"Bearer {token}".encode())

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                return self._send(200, {"ok": True})
            if not self._authorized():
                return self._send(401, {"error": "unauthorized"})
            if self.path == "/status":
                return self._send(200, on_main(sup.status))
            self._send(404, {"error": "not found"})

        def do_PUT(self) -> None:  # noqa: N802
            if not self._authorized():
                return self._send(401, {"error": "unauthorized"})
            if self.path != "/state":
                return self._send(404, {"error": "not found"})
            length = int(self.headers.get("Content-Length", "0"))
            if length > MAX_BODY:
                return self._send(413, {"error": "too large"})
            try:
                desired = Supervisor.parse(json.loads(self.rfile.read(length) or b"{}"))
            except (ValueError, KeyError, TypeError) as e:
                return self._send(400, {"error": f"invalid state: {e}"})
            on_main(sup.apply, desired)
            self._send(200, {"ok": True})

        def log_message(self, fmt: str, *args) -> None:
            log.debug("http: " + fmt, *args)

    return Handler


def main() -> None:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"),
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    Gst.init(None)
    server = MediaServer(
        host=os.environ.get("MEDIAMTX_HOST", "127.0.0.1"),
        srt_port=int(os.environ.get("MEDIAMTX_SRT_PORT", "8890")),
        rtsp_port=int(os.environ.get("MEDIAMTX_RTSP_PORT", "8554")),
        user=os.environ.get("MEDIAMTX_USER", ""),
        password=os.environ.get("MEDIAMTX_PASS", ""),
    )
    sup = Supervisor(server)
    loop = GLib.MainLoop()
    bind = os.environ.get("MIXER_BIND", "127.0.0.1")
    port = int(os.environ.get("MIXER_PORT", "9000"))
    httpd = ThreadingHTTPServer((bind, port), make_handler(sup, os.environ.get("MIXER_TOKEN", "")))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    def shutdown(*_a) -> bool:
        log.info("shutting down")
        sup.stop_all()
        loop.quit()
        return False

    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, shutdown)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, shutdown)
    log.info("mixer listening on %s:%d, MediaMTX at %s", bind, port, server.host)
    loop.run()
    httpd.shutdown()


if __name__ == "__main__":
    main()

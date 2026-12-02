"""Regression tests for P1 fixes in v0.15.187:
1. /status offloads blocking probes via asyncio.to_thread and does not freeze ComfyUI's event loop.
2. _probe_bridge enforces a total wall-clock deadline against slow-drip sockets.
3. _status_probe_ports honors custom loopback bridgeUrl in comfy.settings.json.
4. Mutating routes reject cross-origin browser requests (403); /advertise_bridge also rejects text/plain (415).
5. /civitai/api blocks redirects to non-allowlisted hosts.
"""

import asyncio
import importlib.util
import json
import os
import socket
import sys
import tempfile
import threading
import time
import types
import unittest

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

_REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(_REPO, "py"))

import apps_routes  # noqa: E402
import civitai_proxy  # noqa: E402
import training_routes  # noqa: E402


def _load_init_with_routes(routes):
    prev_server = sys.modules.get("server")
    fake_server = types.ModuleType("server")
    fake_server.PromptServer = types.SimpleNamespace(
        instance=types.SimpleNamespace(
            routes=routes,
            app=types.SimpleNamespace(middlewares=[]),
        )
    )
    sys.modules["server"] = fake_server
    try:
        spec = importlib.util.spec_from_file_location(
            "cmcp_panel_init_sec_test", os.path.join(_REPO, "__init__.py")
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        if prev_server is not None:
            sys.modules["server"] = prev_server
        else:
            sys.modules.pop("server", None)


class PanelSecurityAndNonBlockingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.routes = web.RouteTableDef()
        self.mod = _load_init_with_routes(self.routes)
        apps_routes.register(self.routes, web)
        civitai_proxy.register(self.routes, web)
        training_routes.register(self.routes, web)

        @self.routes.get("/ping")
        async def _ping(_req):
            return web.json_response({"pong": True})

        @self.routes.get("/mock-redirect-evil")
        async def _redir_evil(_req):
            raise web.HTTPFound("http://169.254.169.254/latest/meta-data/")

        @self.routes.get("/mock-redirect-cross-host")
        async def _redir_cross_host(req):
            # Redirect from 127.0.0.1 to localhost (different origin, same test server).
            target = f"http://localhost:{req.url.port}/mock-echo-auth"
            raise web.HTTPFound(target)

        @self.routes.get("/mock-redirect-malformed")
        async def _redir_malformed(_req):
            return web.Response(status=302, headers={"Location": "http://[::1/bad"})

        @self.routes.get("/mock-echo-auth")
        async def _echo_auth(req):
            return web.json_response({"authorization": req.headers.get("Authorization")})

        app = web.Application()
        app.add_routes(self.routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self._orig_host_ok = civitai_proxy._host_ok
        self._orig_apps_env = os.environ.get("COMFYUI_MCP_APPS_DIR")
        os.environ["COMFYUI_MCP_APPS_DIR"] = os.path.join(self.tmpdir.name, "apps")

    async def asyncTearDown(self):
        civitai_proxy._host_ok = self._orig_host_ok
        if self._orig_apps_env is None:
            os.environ.pop("COMFYUI_MCP_APPS_DIR", None)
        else:
            os.environ["COMFYUI_MCP_APPS_DIR"] = self._orig_apps_env
        await self.client.close()
        self.tmpdir.cleanup()

    async def test_status_does_not_block_aiohttp_event_loop(self):
        orig_status_body = self.mod._status_body
        entered = threading.Event()
        release = threading.Event()

        def slow_status():
            entered.set()
            release.wait(timeout=2.0)
            return {"running": False, "port": 9199}

        self.mod._status_body = slow_status
        try:
            status_task = asyncio.create_task(self.client.get("/comfyui_mcp_panel/status"))
            # Wait until slow_status is genuinely executing in the worker thread.
            for _ in range(50):
                if entered.is_set():
                    break
                await asyncio.sleep(0.01)
            self.assertTrue(entered.is_set(), "/status probe should start in background thread")

            t0 = time.monotonic()
            ping = await self.client.get("/ping")
            ping_ms = (time.monotonic() - t0) * 1000
            self.assertEqual(ping.status, 200)
            self.assertLess(ping_ms, 200, "Event loop must stay responsive while /status probes")

            release.set()
            resp = await status_task
            self.assertEqual(resp.status, 200)
            self.assertEqual((await resp.json())["running"], False)
        finally:
            release.set()
            self.mod._status_body = orig_status_body

    def test_probe_bridge_enforces_total_deadline_on_slow_drip(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        stop = threading.Event()

        def drip():
            try:
                srv.settimeout(2.0)
                conn, _ = srv.accept()
                with conn:
                    conn.settimeout(0.2)
                    try:
                        conn.recv(1024)
                    except OSError:
                        pass
                    for _ in range(20):
                        if stop.is_set():
                            break
                        try:
                            conn.sendall(b"X")
                        except OSError:
                            break
                        time.sleep(0.08)
            except OSError:
                pass

        t = threading.Thread(target=drip, daemon=True)
        t.start()
        try:
            t0 = time.monotonic()
            res = self.mod._probe_bridge("127.0.0.1", port, timeout=0.3)
            elapsed = time.monotonic() - t0
            self.assertFalse(res["running"])
            self.assertTrue(res["port_held_by_other_process"])
            self.assertLess(elapsed, 0.9, f"slow-drip probe must obey total deadline, took {elapsed:.2f}s")
        finally:
            stop.set()
            srv.close()
            t.join(timeout=1.0)

    def test_status_probe_ports_reads_custom_loopback_port_from_settings(self):
        user_dir = os.path.join(self.tmpdir.name, "user")
        default_dir = os.path.join(user_dir, "default")
        os.makedirs(default_dir, exist_ok=True)
        settings_path = os.path.join(default_dir, "comfy.settings.json")
        with open(settings_path, "w", encoding="utf-8") as fh:
            json.dump({"comfyui-mcp.bridgeUrl.single": "ws://127.0.0.1:9245"}, fh)

        prev_fp = sys.modules.get("folder_paths")
        sys.modules["folder_paths"] = types.SimpleNamespace(get_user_directory=lambda: user_dir)
        try:
            ports = self.mod._status_probe_ports()
            self.assertIn(9245, ports)
            self.assertEqual(ports[0], 9245)

            # Non-loopback bridgeUrl must be ignored.
            with open(settings_path, "w", encoding="utf-8") as fh:
                json.dump({"comfyui-mcp.bridgeUrl.single": "ws://evil.example:9245"}, fh)
            self.assertNotIn(9245, self.mod._status_probe_ports())
        finally:
            if prev_fp is not None:
                sys.modules["folder_paths"] = prev_fp
            else:
                sys.modules.pop("folder_paths", None)

    async def test_advertise_bridge_blocks_cross_origin_and_text_plain_but_allows_orchestrator(self):
        evil_headers = {"Origin": "https://evil.example", "Content-Type": "application/json"}
        r1 = await self.client.post(
            "/comfyui_mcp_panel/advertise_bridge",
            headers=evil_headers,
            data=json.dumps({"local_url": "ws://127.0.0.1:9333"}),
        )
        self.assertEqual(r1.status, 403)

        r2 = await self.client.post(
            "/comfyui_mcp_panel/advertise_bridge",
            headers={"Origin": "null", "Content-Type": "application/json"},
            data=json.dumps({"local_url": "ws://127.0.0.1:9333"}),
        )
        self.assertEqual(r2.status, 403)

        r3 = await self.client.post(
            "/comfyui_mcp_panel/advertise_bridge",
            headers={"Content-Type": "text/plain"},
            data=json.dumps({"local_url": "ws://127.0.0.1:9333"}),
        )
        self.assertEqual(r3.status, 415)
        self.assertIsNone(self.mod._ADVERTISED_LOCAL_URL)

        # Out-of-band orchestrator (no Origin, application/json) must still succeed.
        r4 = await self.client.post(
            "/comfyui_mcp_panel/advertise_bridge",
            json={"local_url": "ws://127.0.0.1:9333"},
        )
        self.assertEqual(r4.status, 200)
        self.assertEqual(self.mod._ADVERTISED_LOCAL_URL, "ws://127.0.0.1:9333")

    async def test_all_mutating_routes_block_cross_origin(self):
        evil = {"Origin": "https://evil.example"}
        cases = [
            ("POST", "/comfyui_mcp_panel/connect", {"backend": "claude"}),
            ("POST", "/comfyui_mcp_panel/disconnect", {}),
            ("POST", "/comfyui_mcp_panel/apps", {"manifest": {"name": "x"}, "prompt": {"1": {"class_type": "A", "inputs": {}}}}),
            ("POST", "/comfyui_mcp_panel/apps/00000000-0000-4000-8000-000000000001/run", {"values": {}}),
            ("POST", "/comfyui_mcp_panel/civitai/api", {"url": "https://civitai.red/api/v1/models"}),
            ("POST", "/comfyui_mcp_panel/civitai/oauth/logout", {}),
            ("POST", "/comfyui_mcp_panel/training/resolve-paths", {"images": []}),
        ]
        for method, path, payload in cases:
            resp = await self.client.request(method, path, headers=evil, json=payload)
            self.assertEqual(resp.status, 403, f"{method} {path} must reject cross-origin")

    async def test_civitai_api_blocks_redirect_to_disallowed_host(self):
        # Plain HTTP on an allow-listed host must be refused by real _host_ok.
        self.assertFalse(civitai_proxy._host_ok("http://civitai.red/api/v1/models"))
        self.assertTrue(civitai_proxy._host_ok("https://civitai.red/api/v1/models"))

        # Non-object JSON spec returns 400 cleanly (no 500 AttributeError).
        bad_spec = await self.client.post("/comfyui_mcp_panel/civitai/api", json=[1, 2, 3])
        self.assertEqual(bad_spec.status, 400)

        # Sec-Fetch-Site: cross-site without Origin/Referer is rejected (403).
        sfs = await self.client.post(
            "/comfyui_mcp_panel/advertise_bridge",
            headers={"Sec-Fetch-Site": "cross-site", "Content-Type": "application/json"},
            data=json.dumps({"local_url": "ws://127.0.0.1:9333"}),
        )
        self.assertEqual(sfs.status, 403)

        mock_url = str(self.client.make_url("/mock-redirect-evil"))
        civitai_proxy._host_ok = lambda u: u.startswith(str(self.client.make_url("/"))) or u.startswith(f"http://localhost:{self.client.port}/")
        resp = await self.client.post(
            "/comfyui_mcp_panel/civitai/api",
            json={"url": mock_url},
        )
        self.assertEqual(resp.status, 400)
        body = await resp.json()
        self.assertIn("redirect target", body.get("error", ""))

        # Cross-origin redirect even among allowed hosts strips Authorization header.
        cross_resp = await self.client.post(
            "/comfyui_mcp_panel/civitai/api",
            json={
                "url": str(self.client.make_url("/mock-redirect-cross-host")),
                "headers": {"Authorization": "Bearer super-secret-token"},
            },
        )
        self.assertEqual(cross_resp.status, 200)
        cross_body = await cross_resp.json()
        self.assertIsNone(cross_body.get("authorization"))

        # Malformed redirect Location returns 502 non-retryable instead of retrying 3 times.
        bad_loc = await self.client.post(
            "/comfyui_mcp_panel/civitai/api",
            json={"url": str(self.client.make_url("/mock-redirect-malformed"))},
        )
        self.assertEqual(bad_loc.status, 502)
        bad_loc_body = await bad_loc.json()
        self.assertFalse(bad_loc_body.get("retryable", True))


if __name__ == "__main__":
    unittest.main()

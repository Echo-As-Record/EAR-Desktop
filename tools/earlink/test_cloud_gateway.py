import argparse
import asyncio
from contextlib import suppress
import json
from pathlib import Path
import secrets
import tempfile
import unittest
from unittest.mock import patch

from earlink import EarLinkGateway
from earlink_desktop import CLOUD_GATEWAY_FILE, DesktopEndpoint


async def http_get(origin: str, path: str) -> tuple[int, bytes]:
    host_port = origin.removeprefix("http://")
    host, port_str = host_port.split(":")
    reader, writer = await asyncio.open_connection(host, int(port_str))
    try:
        writer.write(f"GET {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n\r\n".encode("ascii"))
        await writer.drain()
        raw = await reader.read()
    finally:
        writer.close()
        with suppress(Exception):
            await writer.wait_closed()
    head, _, body = raw.partition(b"\r\n\r\n")
    status = int(head.decode("latin-1").split("\r\n", 1)[0].split(" ", 2)[1])
    return status, body


class DesktopCloudGatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.addCleanup(patch.stopall)
        gw_key = secrets.token_bytes(32)
        pc_key = secrets.token_bytes(32)
        patch("earlink.gateway.load_secret", return_value=gw_key).start()
        patch("earlink.server.load_secret", return_value=pc_key).start()
        patch("earlink_desktop.load_secret", return_value=pc_key).start()
        patch("earlink_desktop.send", lambda *_a, **_kw: None).start()

        async def handle_upstream(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
            try:
                head = await reader.readuntil(b"\r\n\r\n")
                path = head.decode("latin-1").split(" ", 2)[1]
                payload = json.dumps({"ok": True, "path": path}).encode("utf-8")
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                    + f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n".encode("ascii")
                    + payload
                )
                await writer.drain()
            finally:
                writer.close()
                with suppress(Exception):
                    await writer.wait_closed()

        self.upstream = await asyncio.start_server(handle_upstream, "127.0.0.1", 0)
        self.addCleanup(self.upstream.close)
        upstream_port = self.upstream.sockets[0].getsockname()[1]

        self.gateway = EarLinkGateway(
            state_dir=self.root / "gateway",
            upstream_origin=f"http://127.0.0.1:{upstream_port}",
            bind_addr="127.0.0.1:0",
            name="Test Cloud Gateway",
        )
        await self.gateway.start()
        self.addAsyncCleanup(self.gateway.close)

    def _make_desktop(self) -> DesktopEndpoint:
        args = argparse.Namespace(
            state_dir=self.root / "desktop",
            name="Test EAR Desktop",
            relay=None,
            relay_quic_port=7842,
            bind="127.0.0.1:0",
            allow_file_key=True,
        )
        return DesktopEndpoint(args)

    async def test_pair_forward_persist_and_unpair_isolated_from_phone_peers(self):
        async with asyncio.timeout(30):
            desktop = self._make_desktop()
            await desktop.server.start()
            desktop.ready = True
            try:
                self.assertEqual(desktop.status()["cloud_gateway"]["state"], "unpaired")
                invite = self.gateway.create_invite()
                status = await desktop.request("gateway.pair", {"invite": invite})
                gw_info = status["cloud_gateway"]
                self.assertEqual(gw_info["state"], "ready")
                self.assertEqual(gw_info["endpoint_id"], self.gateway.endpoint_id)
                self.assertEqual(gw_info["name"], "Test Cloud Gateway")
                self.assertTrue(gw_info["local_origin"].startswith("http://127.0.0.1:"))
                # Phone recorder peers remain empty (isolated from cloud-gateway.json)
                self.assertEqual(status["peers"], [])
                self.assertTrue((self.root / "desktop" / CLOUD_GATEWAY_FILE).is_file())

                code, body = await http_get(gw_info["local_origin"], "/v1/session")
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(body), {"ok": True, "path": "/v1/session"})
            finally:
                await desktop._close_gateway_tunnel()
                await desktop.server.close()

            # Restart DesktopEndpoint and verify saved cloud-gateway.json auto-activates
            restarted = self._make_desktop()
            await restarted.server.start()
            try:
                await restarted.load_saved_gateway()
                restarted.ready = True
                gw_after = restarted.status()["cloud_gateway"]
                self.assertEqual(gw_after["state"], "ready")
                code, body = await http_get(gw_after["local_origin"], "/v1/me")
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(body), {"ok": True, "path": "/v1/me"})

                unpaired = await restarted.request("gateway.unpair", {})
                self.assertEqual(unpaired["cloud_gateway"]["state"], "unpaired")
                self.assertFalse((self.root / "desktop" / CLOUD_GATEWAY_FILE).exists())
            finally:
                await restarted._close_gateway_tunnel()
                await restarted.server.close()

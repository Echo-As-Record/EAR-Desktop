"""EarLink endpoint supervised by the EAR Desktop main process over stdio."""

import argparse
import asyncio
import base64
from contextlib import suppress
from dataclasses import asdict
import io
import json
import logging
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
from urllib.parse import urlsplit
import uuid

import iroh
from iroh import IrohError
import qrcode
from qrcode.image.pure import PyPNGImage

from earlink import EarLinkHttpTunnel, EarLinkServer, PairingRequest, ProtocolError, pair_gateway
from earlink.http_tunnel import parse_invite_descriptor
from earlink.identity import load_secret
from earlink.wire import DEFAULT_RELAY_QUIC_PORT, ENDPOINT_ID, direct_addresses, display_name, relay_address, valid
from capture_inbox import CaptureInbox
from recording_imports import ImportRejected, RecordingImports, recording_request
from relay_admission import check_admission, has_managed_admission, watch_admission


REQUEST_LIMIT = 65_536
IMPORT_LIMIT = 4
INVITE_SECONDS = 120
GATEWAY_PAIR_TIMEOUT = 35
CLOUD_GATEWAY_FILE = "cloud-gateway.json"


def send(message: dict) -> None:
    sys.stdout.buffer.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


def stdio_requests() -> asyncio.Queue[bytes]:
    queue = asyncio.Queue()
    loop = asyncio.get_running_loop()

    def read() -> None:
        pending = b""
        try:
            while data := os.read(sys.stdin.fileno(), 4096):
                *lines, pending = (pending + data).split(b"\n")
                for line in lines:
                    if len(line) > REQUEST_LIMIT:
                        return
                    if line:
                        loop.call_soon_threadsafe(queue.put_nowait, line)
                if len(pending) > REQUEST_LIMIT:
                    return
        except (OSError, ValueError, RuntimeError):
            pass
        finally:
            with suppress(RuntimeError):
                loop.call_soon_threadsafe(queue.put_nowait, b"")

    # A blocking Windows stdin pipe may remain open until after our shutdown reply.
    threading.Thread(target=read, daemon=True).start()
    return queue


def normalize_gateway_peer(raw: object) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("Invalid cloud gateway configuration")
    endpoint_id = raw.get("id")
    relay = raw.get("relay", "")
    port = raw.get("relay_quic_port", DEFAULT_RELAY_QUIC_PORT)
    addrs = raw.get("addrs", [])
    name = display_name(raw.get("name", "EAR Gateway"))
    if (
        not valid(ENDPOINT_ID, endpoint_id)
        or not isinstance(relay, str)
        or (relay and urlsplit(relay_address(relay)).scheme != "https")
        or type(port) is not int
        or not 1 <= port <= 65_535
        or not isinstance(addrs, list)
        or len(addrs) > 16
        or not all(isinstance(item, str) for item in addrs)
        or len(direct_addresses(addrs)) != len(addrs)
    ):
        raise ValueError("Invalid cloud gateway configuration")
    return {
        "id": endpoint_id,
        "name": name,
        "relay": relay_address(relay) if relay else "",
        "relay_quic_port": port,
        "addrs": direct_addresses(addrs),
    }


def stage_gateway_file(state_dir: Path, peer: dict) -> Path:
    state_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=state_dir, prefix=".cloud-gateway-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(peer, handle, ensure_ascii=False, separators=(",", ":"))
            handle.flush()
            os.fsync(handle.fileno())
        with suppress(OSError):
            os.chmod(temp, 0o600)
        return Path(temp)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise


class DesktopEndpoint:
    def __init__(self, args: argparse.Namespace):
        self.state_dir: Path = args.state_dir
        self.allow_file_key: bool = args.allow_file_key
        self.server = EarLinkServer(
            relay_url=args.relay,
            relay_quic_port=args.relay_quic_port,
            bind_addr=args.bind,
            state_dir=args.state_dir,
            name=args.name,
            allow_file_key=args.allow_file_key,
            approve_pairing=self.approve_pairing,
        )
        self.inbox = CaptureInbox(args.state_dir, self.recording_changed)
        # EarLink v1 uses this inbox for authenticated file streams.
        self.server._inbox = self.inbox
        self.imports = RecordingImports(args.state_dir)
        self.pairing: tuple[str, asyncio.Future[bool]] | None = None
        self.importing: dict[str, tuple[dict, asyncio.Task[dict]]] = {}
        self.gateway_peer: dict | None = None
        self.gateway_tunnel: EarLinkHttpTunnel | None = None
        self.gateway_aux_endpoint: iroh.Endpoint | None = None
        self.gateway_error: str | None = None
        self.gateway_revision = 1
        self.gateway_busy = False
        self.ready = False
        self.closing = False
        self.server.register_handler("recording.import", self.receive_recording)

    def cloud_gateway_status(self) -> dict:
        tunnel = self.gateway_tunnel
        peer = self.gateway_peer
        if tunnel is not None and peer is not None and tunnel.port > 0:
            return {
                "revision": self.gateway_revision,
                "state": "ready",
                "endpoint_id": peer["id"],
                "name": peer["name"],
                "relay": peer["relay"] or None,
                "local_origin": tunnel.origin,
                "connected": tunnel.connected,
                "error": tunnel.last_error,
            }
        if self.gateway_error is not None:
            return {
                "revision": self.gateway_revision,
                "state": "error",
                "endpoint_id": peer["id"] if peer else None,
                "name": peer["name"] if peer else None,
                "relay": (peer["relay"] or None) if peer else None,
                "local_origin": None,
                "connected": False,
                "error": self.gateway_error,
            }
        return {
            "revision": self.gateway_revision,
            "state": "unpaired",
            "endpoint_id": None,
            "name": None,
            "relay": None,
            "local_origin": None,
            "connected": False,
            "error": None,
        }

    def status(self) -> dict:
        return {
            "endpoint_id": self.server.endpoint_id,
            "peers": [asdict(peer) for peer in self.server.peers()],
            "receiving_enabled": self.inbox.enabled,
            "receiving_files": len(self.inbox.transfers),
            "importing_recordings": len(self.importing),
            "cloud_gateway": self.cloud_gateway_status(),
        }

    async def _endpoint_for_gateway(self, peer: dict) -> tuple[iroh.Endpoint, iroh.Endpoint | None]:
        relay = peer.get("relay") or ""
        port = peer.get("relay_quic_port", DEFAULT_RELAY_QUIC_PORT)
        server_relay = self.server.relay_url or ""
        if not relay or (relay == server_relay and port == self.server.relay_quic_port):
            return self.server._running_endpoint(), None
        if urlsplit(relay).scheme != "https":
            raise ValueError("Cloud gateway relay must use HTTPS")
        relays = iroh.RelayMap.empty()
        relays.insert(iroh.RelayConfig(url=relay, quic_port=port))
        aux = await iroh.Endpoint.bind(
            iroh.EndpointOptions(
                preset=iroh.preset_minimal(),
                relay_mode=iroh.RelayMode.custom(relays),
                secret_key=load_secret(self.state_dir, self.allow_file_key),
            )
        )
        return aux, aux

    async def _stage_gateway_tunnel(self, peer: dict) -> tuple[EarLinkHttpTunnel, iroh.Endpoint | None]:
        endpoint, aux = await self._endpoint_for_gateway(peer)
        try:
            tunnel = EarLinkHttpTunnel(endpoint, peer)
            await tunnel.start()
            return tunnel, aux
        except BaseException:
            if aux is not None:
                with suppress(Exception):
                    await aux.close()
            raise

    def _swap_gateway_tunnel(
        self,
        peer: dict | None,
        tunnel: EarLinkHttpTunnel | None,
        aux: iroh.Endpoint | None,
    ) -> tuple[EarLinkHttpTunnel | None, iroh.Endpoint | None]:
        old_tunnel, self.gateway_tunnel = self.gateway_tunnel, tunnel
        old_aux, self.gateway_aux_endpoint = self.gateway_aux_endpoint, aux
        self.gateway_peer = peer
        self.gateway_error = None
        self.gateway_revision += 1
        return old_tunnel, old_aux

    async def _dispose_tunnel_pair(
        self,
        tunnel: EarLinkHttpTunnel | None,
        aux: iroh.Endpoint | None,
    ) -> None:
        if tunnel is not None:
            with suppress(Exception):
                await tunnel.close()
        if aux is not None:
            with suppress(Exception):
                await aux.close()

    async def _close_gateway_tunnel(self) -> None:
        old_tunnel, old_aux = self._swap_gateway_tunnel(self.gateway_peer, None, None)
        await self._dispose_tunnel_pair(old_tunnel, old_aux)

    async def load_saved_gateway(self) -> None:
        path = self.state_dir / CLOUD_GATEWAY_FILE
        if not path.exists():
            return
        try:
            if path.is_symlink():
                raise ValueError("Unsafe cloud gateway configuration file")
            raw = await asyncio.to_thread(path.read_text, "utf-8")
            peer = normalize_gateway_peer(json.loads(raw))
            tunnel, aux = await self._stage_gateway_tunnel(peer)
            old_tunnel, old_aux = self._swap_gateway_tunnel(peer, tunnel, aux)
            await self._dispose_tunnel_pair(old_tunnel, old_aux)
        except Exception as exc:
            self.gateway_error = str(exc) or "Failed to load cloud gateway"
            self.gateway_revision += 1

    async def pair_cloud_gateway(self, invite: str) -> dict:
        if self.gateway_busy:
            raise ValueError("Gateway pairing is already in progress")
        self.gateway_busy = True
        try:
            try:
                parsed = parse_invite_descriptor(invite)
            except ProtocolError as exc:
                raise ValueError(str(exc)) from exc
            if parsed["relay"] and urlsplit(parsed["relay"]).scheme != "https":
                raise ValueError("Cloud gateway relay must use HTTPS")

            async with asyncio.timeout(GATEWAY_PAIR_TIMEOUT):
                endpoint, pair_aux = await self._endpoint_for_gateway(parsed)
                try:
                    paired = await pair_gateway(endpoint, invite, client_name=self.server.name)
                    peer = normalize_gateway_peer(paired)
                except ProtocolError as exc:
                    raise ValueError(str(exc)) from exc
                except IrohError as exc:
                    raise RuntimeError(f"Gateway unreachable: {exc.message()}") from exc
                finally:
                    if pair_aux is not None:
                        with suppress(Exception):
                            await pair_aux.close()

                new_tunnel, new_aux = await self._stage_gateway_tunnel(peer)
                staged_file = None
                try:
                    staged_file = await asyncio.to_thread(stage_gateway_file, self.state_dir, peer)
                    os.replace(staged_file, self.state_dir / CLOUD_GATEWAY_FILE)
                    old_tunnel, old_aux = self._swap_gateway_tunnel(peer, new_tunnel, new_aux)
                except BaseException:
                    if staged_file is not None:
                        staged_file.unlink(missing_ok=True)
                    await self._dispose_tunnel_pair(new_tunnel, new_aux)
                    raise

            try:
                if self.ready and not self.closing:
                    with suppress(OSError):
                        send({"method": "gateway.changed", "params": self.cloud_gateway_status()})
            finally:
                await self._dispose_tunnel_pair(old_tunnel, old_aux)
            return self.status()
        except TimeoutError as exc:
            raise RuntimeError("Gateway unreachable: timed out") from exc
        finally:
            self.gateway_busy = False

    async def unpair_cloud_gateway(self) -> dict:
        if self.gateway_busy:
            raise ValueError("Gateway pairing is already in progress")
        self.gateway_busy = True
        try:
            path = self.state_dir / CLOUD_GATEWAY_FILE
            await asyncio.to_thread(path.unlink, True)
            old_tunnel, old_aux = self._swap_gateway_tunnel(None, None, None)
            try:
                if self.ready and not self.closing:
                    with suppress(OSError):
                        send({"method": "gateway.changed", "params": self.cloud_gateway_status()})
            finally:
                await self._dispose_tunnel_pair(old_tunnel, old_aux)
            return self.status()
        finally:
            self.gateway_busy = False

    def recording_changed(self) -> None:
        if self.ready and not self.closing:
            with suppress(OSError):
                send({"method": "recording.state"})

    async def watch_relay_admission(self) -> None:
        endpoint_id = self.server.endpoint_id

        def notify(state: str) -> None:
            send({"method": "relay.admission", "params": {"endpoint_id": endpoint_id, "state": state}})

        with suppress(BrokenPipeError):
            await watch_admission(self.server._running_endpoint().online, notify)

    async def approve_pairing(self, request: PairingRequest) -> bool:
        request_id = uuid.uuid4().hex
        answer = asyncio.get_running_loop().create_future()
        self.pairing = (request_id, answer)
        try:
            send({"method": "pairing.requested", "params": {
                "request_id": request_id,
                "endpoint_id": request.endpoint_id,
                "name": request.name,
                "expires_in_ms": max(0, int(request.expires_in * 1000)),
            }})
            return await answer
        finally:
            self.pairing = None

    async def receive_recording(self, peer_id: str, args: dict) -> dict:
        if not self.inbox.enabled:
            return {"imported": False, "error": "receiving_paused"}
        try:
            request = recording_request(args)
        except ImportRejected as exc:
            return {"imported": False, "error": str(exc)}

        running = self.importing.get(peer_id)
        if running is not None:
            if running[0] != request:
                return {"imported": False, "error": "busy"}
            return await asyncio.shield(running[1])
        if not self.ready or self.closing or len(self.importing) >= IMPORT_LIMIT:
            return {"imported": False, "error": "busy"}
        task = asyncio.create_task(self.import_recording(peer_id, request, self.inbox.revision))
        self.importing[peer_id] = (request, task)
        self.recording_changed()
        # The peer can disconnect or its command can expire while the file copy runs.
        # The import keeps ownership until it has committed or removed the staged files.
        return await asyncio.shield(task)

    async def import_recording(self, peer_id: str, request: dict, revision: int) -> dict:
        pending = None
        try:
            peer_name = next((peer.name for peer in self.server.peers() if peer.endpoint_id == peer_id), None)
            pending = await asyncio.to_thread(self.imports.prepare, peer_id, request, peer_name)
            if not self.inbox.enabled or self.inbox.revision != revision:
                raise ImportRejected("receiving_paused")
            if self.closing or not any(peer.endpoint_id == peer_id for peer in self.server.peers()):
                raise ImportRejected("device_removed")
            if pending is not None:
                self.imports.publish(peer_id, request["id"], pending)
                with suppress(OSError):
                    send({"method": "recording.imported", "params": {"endpoint_id": peer_id, "id": request["id"]}})
            return {"id": request["id"], "imported": True}
        except ImportRejected as exc:
            return {"imported": False, "error": str(exc)}
        except (OSError, ValueError, TypeError, KeyError):
            return {"imported": False, "error": "storage_error"}
        finally:
            if pending is not None:
                shutil.rmtree(pending, ignore_errors=True)
            self.importing.pop(peer_id, None)
            self.recording_changed()

    async def request(self, method: str, params: dict) -> dict:
        match method:
            case "status":
                return self.status()
            case "gateway.pair":
                invite = params.get("invite")
                if not isinstance(invite, str) or not invite.strip():
                    raise ValueError("A gateway pairing invite is required")
                return await self.pair_cloud_gateway(invite.strip())
            case "gateway.unpair":
                return await self.unpair_cloud_gateway()
            case "recording.set_receiving":
                enabled = params.get("enabled")
                if type(enabled) is not bool:
                    raise ValueError("Recording reception requires a boolean")
                self.inbox.configure(enabled)
                return self.status()
            case "relay.check":
                if not self.server.relay_url:
                    return {"state": "unavailable"}
                online = self.server._running_endpoint().online
                return {"state": await check_admission(online, has_managed_admission(self.server.relay_url))}
            case "invite":
                text = self.server.create_invite(expires_in=INVITE_SECONDS)
                buffer = io.BytesIO()
                qrcode.make(text, image_factory=PyPNGImage, box_size=6).save(buffer)
                return {
                    "text": text,
                    "qr_png": base64.b64encode(buffer.getvalue()).decode("ascii"),
                    "expires_in_ms": INVITE_SECONDS * 1000,
                }
            case "pairing.respond":
                approved = params.get("approved")
                if type(approved) is not bool:
                    raise ValueError("A pairing decision is required")
                pairing = self.pairing
                if pairing is None or pairing[0] != params.get("request_id") or pairing[1].done():
                    raise ValueError("Pairing request expired")
                pairing[1].set_result(approved)
                return {"accepted": True}
            case "peer.remove":
                endpoint_id = params.get("endpoint_id")
                if not valid(ENDPOINT_ID, endpoint_id):
                    raise ValueError("Invalid device ID")
                return {"removed": self.server.remove_peer(endpoint_id)}
            case "recording.list":
                limit = params.get("limit", 100)
                if type(limit) is not int or not 1 <= limit <= 100:
                    raise ValueError("Invalid recording list limit")
                return {"recordings": await asyncio.to_thread(self.imports.list, limit)}
            case "shutdown":
                self.closing = True
                return {"stopped": True}
            case _:
                raise ValueError("Unsupported method")

    async def run(self) -> None:
        await self.server.start()
        admission = None
        in_flight: set[asyncio.Task] = set()
        shutdown_event = asyncio.Event()

        async def handle_rpc(req_id: int | str, method: object, params: object) -> None:
            try:
                if not isinstance(method, str) or not isinstance(params, dict):
                    raise ValueError("Invalid request")
                result = {"result": await self.request(method, params)}
            except asyncio.CancelledError:
                raise
            except IrohError as error:
                result = {"error": {"message": f"Gateway unreachable: {error.message()}"}}
            except (RuntimeError, ValueError) as error:
                result = {"error": {"message": str(error)}}
            except OSError:
                result = {"error": {"message": "Local EarLink storage is unavailable"}}
            except Exception:
                result = {"error": {"message": "EarLink could not complete the request"}}
            try:
                send({"id": req_id, **result})
            except OSError:
                shutdown_event.set()
                return
            if self.closing:
                shutdown_event.set()

        async def consume_stdio(queue: asyncio.Queue[bytes]) -> None:
            while line := await queue.get():
                try:
                    request = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(request, dict) or type(request.get("id")) not in (int, str):
                    continue
                task = asyncio.create_task(handle_rpc(request["id"], request.get("method"), request.get("params", {})))
                in_flight.add(task)
                task.add_done_callback(in_flight.discard)
                if request.get("method") == "shutdown":
                    await task
                    break
            shutdown_event.set()

        reader_task = None
        try:
            await asyncio.to_thread(self.imports.remove_interrupted)
            await self.load_saved_gateway()
            self.ready = True
            send({"method": "ready", "params": self.status()})
            if has_managed_admission(self.server.relay_url):
                admission = asyncio.create_task(self.watch_relay_admission())
            queue = stdio_requests()
            reader_task = asyncio.create_task(consume_stdio(queue))
            await shutdown_event.wait()
        finally:
            self.closing = True
            if reader_task is not None:
                reader_task.cancel()
                await asyncio.gather(reader_task, return_exceptions=True)
            pending_rpc = tuple(in_flight)
            for task in pending_rpc:
                task.cancel()
            await asyncio.gather(*pending_rpc, return_exceptions=True)
            if admission is not None:
                admission.cancel()
                await asyncio.gather(admission, return_exceptions=True)
            await self._close_gateway_tunnel()
            await self.server.close()
            await asyncio.gather(*(task for _, task in self.importing.values()), return_exceptions=True)


def main() -> None:
    if sys.argv[1:] == ["--cloud"]:
        import cloud_sender
        cloud_sender.main()
        return
    parser = argparse.ArgumentParser(description="EAR Desktop EarLink helper")
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--name", default="EAR Desktop")
    parser.add_argument("--relay")
    parser.add_argument("--relay-quic-port", type=int, default=7842)
    parser.add_argument("--bind", help="Override the local UDP bind address for development")
    parser.add_argument("--allow-file-key", action="store_true", help="Use a local POSIX test identity")
    parser.add_argument("--debug", action="store_true", help="Show EarLink SDK diagnostics on stderr")
    args = parser.parse_args()
    args.state_dir = args.state_dir.expanduser().resolve()
    if args.debug:
        logging.basicConfig(level=logging.DEBUG, stream=sys.stderr)
    try:
        asyncio.run(DesktopEndpoint(args).run())
    except BrokenPipeError:
        pass
    except IrohError as error:
        detail = error.debug_message() if args.debug else error.message()
        print(f"EarLink could not start or continue: {detail}", file=sys.stderr)
        sys.exit(1)
    except (RuntimeError, ValueError, OSError) as error:
        print(f"EarLink could not start or continue: {error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

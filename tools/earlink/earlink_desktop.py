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
import threading
import uuid

from iroh import IrohError
import qrcode
from qrcode.image.pure import PyPNGImage

from earlink import EarLinkServer, PairingRequest
from earlink.wire import ENDPOINT_ID, valid
from capture_inbox import CaptureInbox
from recording_imports import ImportRejected, RecordingImports, recording_request
from relay_admission import check_admission, has_managed_admission, watch_admission


REQUEST_LIMIT = 65_536
IMPORT_LIMIT = 4
INVITE_SECONDS = 120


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


class DesktopEndpoint:
    def __init__(self, args: argparse.Namespace):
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
        self.ready = False
        self.closing = False
        self.server.register_handler("recording.import", self.receive_recording)

    def status(self) -> dict:
        return {
            "endpoint_id": self.server.endpoint_id, "peers": [asdict(peer) for peer in self.server.peers()],
            "receiving_enabled": self.inbox.enabled, "receiving_files": len(self.inbox.transfers),
            "importing_recordings": len(self.importing),
        }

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
        try:
            await asyncio.to_thread(self.imports.remove_interrupted)
            self.ready = True
            send({"method": "ready", "params": self.status()})
            if has_managed_admission(self.server.relay_url):
                admission = asyncio.create_task(self.watch_relay_admission())
            queue = stdio_requests()
            while line := await queue.get():
                try:
                    request = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(request, dict) or type(request.get("id")) not in (int, str):
                    continue
                method, params = request.get("method"), request.get("params", {})
                try:
                    if not isinstance(method, str) or not isinstance(params, dict):
                        raise ValueError("Invalid request")
                    result = {"result": await self.request(method, params)}
                except (RuntimeError, ValueError) as error:
                    result = {"error": {"message": str(error)}}
                except OSError:
                    result = {"error": {"message": "Local EarLink storage is unavailable"}}
                send({"id": request["id"], **result})
                if self.closing:
                    break
        finally:
            self.closing = True
            if admission is not None:
                admission.cancel()
                await asyncio.gather(admission, return_exceptions=True)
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

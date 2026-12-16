"""One outgoing operation per subprocess. The account token never enters this process."""

import asyncio
import base64
import hashlib
import json
from pathlib import Path
import sys
import time
import uuid

import iroh
from earlink.identity import load_secret
from relay_admission import check_admission, has_managed_admission
from earlink.transfer import send_file
from earlink.wire import (
    DATA_ALPN, DEFAULT_RELAY_QUIC_PORT, ENDPOINT_ID, PAIR_ALPN,
    direct_addresses, read_frame, relay_address, valid, write_frame,
)


def descriptor(invite):
    if not invite.startswith("earlink-pair:") or len(invite) > 8192:
        raise ValueError
    encoded = invite.split(":", 1)[1]
    data = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    if data["v"] != 1 or not data["invite"] or not valid(ENDPOINT_ID, data["id"]):
        raise ValueError
    return data


async def exchange(endpoint, peer, request):
    address = iroh.EndpointAddr(iroh.EndpointId.from_string(peer["id"]),
                                peer["relay"] or None, direct_addresses(peer.get("addrs", [])))
    pairing = request["op"] == "pair"
    async with asyncio.timeout(30):
        conn = await endpoint.connect(address, PAIR_ALPN if pairing else DATA_ALPN)
    try:
        async with asyncio.timeout(30):
            stream = await conn.open_bi()
            if pairing:
                await write_frame(stream.send(), {"type": "pair", "invite": peer["invite"], "name": "EAR Desktop"})
                if (await read_frame(stream.recv())).get("type") != "paired":
                    raise ValueError
                return {key: peer[key] for key in ("id", "relay", "relay_quic_port", "addrs") if key in peer}
            await write_frame(stream.send(), {"type": "hello"})
            if (await read_frame(stream.recv())).get("type") != "hello":
                raise ValueError

        async def command(action):
            identifier = uuid.uuid4().hex
            async with asyncio.timeout(90):
                await write_frame(stream.send(), {
                    "type": "command", "id": identifier, "action": action,
                    "args": request["args"], "expires_at": int(time.time() * 1000) + 90000,
                })
                reply = await read_frame(stream.recv())
            if reply.get("type") != "result" or reply.get("id") != identifier or reply.get("ok") is not True:
                raise ValueError
            return reply["value"]

        path = Path(request["path"])
        info = request["args"]["attachment"]
        if path.is_symlink() or not path.is_file() or path.name != info["name"] or path.stat().st_size != info["size"]:
            return {"error": "changed_attachment"}
        with path.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != info["sha256"]:
                return {"error": "changed_attachment"}
        prepared = await command("material.prepare")
        if "error" in prepared:
            return prepared
        if prepared["upload_required"] is False:
            return prepared["receipt"]
        if prepared["upload_required"] is not True:
            raise ValueError
        sent = await send_file(conn, path)
        if sent.sha256 != info["sha256"] or sent.size != info["size"]:
            return {"error": "changed_attachment"}
        return await command("material.submit")
    finally:
        conn.close(0, b"done")


async def run(request):
    iroh.iroh_ffi.uniffi_set_event_loop(asyncio.get_running_loop())
    secret = load_secret(Path(request["profile"]), False)
    endpoint_id = str(iroh.SecretKey.from_bytes(secret).public())
    if request["op"] == "identity":
        return {"endpoint": endpoint_id}
    if endpoint_id != request["endpoint"]:
        return {"error": "identity_changed"}
    peer = descriptor(request["invite"]) if request["op"] == "pair" else request["peer"]
    mode = iroh.RelayMode.disabled()
    if peer["relay"]:
        relay = relay_address(peer["relay"])
        if not relay.startswith("https://"):
            raise ValueError
        relays = iroh.RelayMap.empty()
        relays.insert(iroh.RelayConfig(url=relay, quic_port=peer.get("relay_quic_port", DEFAULT_RELAY_QUIC_PORT)))
        mode = iroh.RelayMode.custom(relays)
    endpoint = await iroh.Endpoint.bind(iroh.EndpointOptions(
        preset=iroh.preset_minimal(), relay_mode=mode, secret_key=secret,
    ))
    try:
        try:
            return await exchange(endpoint, peer, request)
        except (TimeoutError, iroh.IrohError):
            # A reachable managed relay may still require approval of this
            # outgoing key. Never probe a user-supplied URL or prevent direct pairing.
            if request["op"] == "pair" and has_managed_admission(peer.get("relay")):
                if await check_admission(endpoint.online, True) == "approval_pending":
                    return {"error": "relay_pending"}
            raise
    finally:
        await endpoint.close()


def main():
    try:
        result = asyncio.run(run(json.loads(sys.stdin.buffer.readline(65536))))
    except Exception:
        result = {"error": "transport"}
    print(json.dumps(result), flush=True)

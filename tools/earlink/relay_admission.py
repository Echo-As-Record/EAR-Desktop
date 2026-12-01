"""Observe admission for the EAR Desktop deployment's managed relay."""

import asyncio
from collections.abc import Callable, Coroutine
from http.client import HTTPSConnection, HTTPException
import json


MANAGED_RELAY_HOST = "relay.mythlink.cn"
MANAGED_RELAY_PORT = 30000
MANAGED_RELAY_URL = f"https://{MANAGED_RELAY_HOST}:{MANAGED_RELAY_PORT}"


def has_managed_admission(relay_url: str | None) -> bool:
    return relay_url is not None and relay_url.removesuffix("/").lower() == MANAGED_RELAY_URL


def _relay_healthy() -> bool:
    # Use the one known origin and never follow redirects or send identity data.
    connection = HTTPSConnection(MANAGED_RELAY_HOST, MANAGED_RELAY_PORT, timeout=2.5)
    try:
        connection.request("GET", "/healthz")
        response = connection.getresponse()
        if response.status != 200:
            return False
        payload = response.read(4097)
        value = json.loads(payload) if len(payload) <= 4096 else None
        return isinstance(value, dict) and value.get("status") == "ok"
    except (OSError, HTTPException, ValueError):
        return False
    finally:
        connection.close()


async def watch_admission(
    wait_online: Callable[[], Coroutine[None, None, None]],
    notify: Callable[[str], None],
    *,
    interval: float = 5,
) -> None:
    state = "checking"
    notify(state)
    online = asyncio.create_task(wait_online())
    try:
        while True:
            await asyncio.wait((online,), timeout=interval)
            if not online.done():
                healthy = await asyncio.to_thread(_relay_healthy)
                if not online.done():
                    next_state = "approval_pending" if healthy else "unavailable"
                    if next_state != state:
                        state = next_state
                        notify(state)
                    continue
            await online
            notify("online")
            return
    finally:
        online.cancel()
        await asyncio.gather(online, return_exceptions=True)


async def check_admission(
    wait_online: Callable[[], Coroutine[None, None, None]], managed: bool,
) -> str:
    online = asyncio.create_task(wait_online())
    try:
        await asyncio.wait((online,), timeout=3)
        healthy = managed and not online.done() and await asyncio.to_thread(_relay_healthy)
        if online.done():
            await online
            return "online"
        return "approval_pending" if healthy else "unavailable"
    finally:
        online.cancel()
        await asyncio.gather(online, return_exceptions=True)

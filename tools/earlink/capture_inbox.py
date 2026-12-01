"""Persist receipt intake policy and pause the helper's authenticated inbox."""

import asyncio
from collections.abc import Callable
import json
import os
from pathlib import Path
import tempfile

from earlink.transfer import FileInfo, Inbox
from earlink.wire import ProtocolError


class CaptureInbox(Inbox):
    def __init__(self, root: Path, changed: Callable[[], None]):
        super().__init__(root / "received")
        self.settings = root / "receiving.json"
        self.changed = changed
        self.transfers: set[asyncio.Task] = set()
        self.revision = 0
        try:
            self.enabled = json.loads(self.settings.read_text(encoding="utf-8")) is True
        except FileNotFoundError:
            self.enabled = True
        except (OSError, ValueError):
            self.enabled = False

    def configure(self, enabled: bool) -> None:
        if enabled == self.enabled:
            return
        pending = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", prefix=".receiving-", dir=self.settings.parent, delete=False,
            ) as temporary:
                pending = Path(temporary.name)
                json.dump(enabled, temporary)
                temporary.flush()
                os.fsync(temporary.fileno())
            pending.replace(self.settings)
        finally:
            if pending is not None:
                pending.unlink(missing_ok=True)
        self.enabled = enabled
        self.revision += 1
        if not enabled:
            for transfer in self.transfers:
                transfer.cancel()
        self.changed()

    async def _receive(self, peer_id: str, info: FileInfo, sender, receiver) -> tuple[Path, bool]:
        if not self.enabled:
            raise ProtocolError("Desktop recording reception is paused")
        transfer = asyncio.create_task(super()._receive(peer_id, info, sender, receiver))
        self.transfers.add(transfer)
        self.changed()
        try:
            return await transfer
        except asyncio.CancelledError:
            if asyncio.current_task().cancelling():
                raise
            raise ProtocolError("Desktop recording reception is paused") from None
        finally:
            self.transfers.discard(transfer)
            self.changed()

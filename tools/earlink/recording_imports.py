"""Persist complete recordings assembled from EarLink's authenticated inbox."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import time

from earlink import FileInfo, ProtocolError
from earlink.wire import ENDPOINT_ID, MAX_FRAME, TRANSFER_ID, valid


MAX_TIMESTAMP = 253402300799999
MAX_AUDIO_BYTES = 256 * 1024**2
MAX_CONTEXT_BYTES = 32 * 1024**2
MANIFEST = "recording.json"
AUDIO = "recording.m4a"
CONTEXT = "context.jsonl.gz"


class ImportRejected(Exception):
    """An import that cannot proceed, identified by its application error code."""


def recording_request(args: dict) -> dict:
    if not isinstance(args, dict):
        raise ImportRejected("invalid_recording")
    job_id, start, end, audio, context = (
        args.get(key) for key in ("id", "started_at_ms", "ended_at_ms", "audio", "context")
    )
    if (
        not valid(TRANSFER_ID, job_id)
        or not valid(TRANSFER_ID, audio)
        or type(start) is not int
        or type(end) is not int
        or not 0 <= start <= end <= MAX_TIMESTAMP
        or (context is not None and (not valid(TRANSFER_ID, context) or audio == context))
    ):
        raise ImportRejected("invalid_recording")
    return {"id": job_id, "started_at_ms": start, "ended_at_ms": end, "audio": audio, "context": context}


def _local_json(path: Path) -> dict:
    if path.resolve() != path or not path.is_file():
        raise FileNotFoundError(path.name)
    with path.open("rb") as source:
        body = source.read(MAX_FRAME + 1)
    if len(body) > MAX_FRAME:
        raise ValueError("Local metadata exceeds the frame limit")
    value = json.loads(body)
    if not isinstance(value, dict):
        raise ValueError("Local metadata must be an object")
    return value


def _sync_directory(path: Path) -> None:
    if os.name == "posix":
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def _copy_attachment(inbox: Path, file_id: str, output: Path, *, audio: bool) -> FileInfo:
    directory = inbox / file_id
    try:
        info = FileInfo.parse(_local_json(directory / "metadata.json"))
        if info.id != file_id:
            raise ImportRejected("invalid_recording")
        origin = directory / "files" / info.name
        if origin.resolve() != origin or not origin.is_file():
            raise ImportRejected("missing_files")
        suffix, limit = (".m4a", MAX_AUDIO_BYTES) if audio else (".jsonl.gz", MAX_CONTEXT_BYTES)
        if not info.name.lower().endswith(suffix) or not 18 <= info.size <= limit:
            raise ImportRejected("invalid_recording")
    except FileNotFoundError as exc:
        raise ImportRejected("missing_files") from exc
    except (ValueError, ProtocolError) as exc:
        raise ImportRejected("invalid_recording") from exc

    digest = hashlib.sha256()
    with origin.open("rb") as source, output.open("xb") as destination:
        header = source.read(12)
        if len(header) != 12 or (header[4:8] != b"ftyp" if audio else header[:3] != b"\x1f\x8b\x08"):
            raise ImportRejected("invalid_recording")
        source.seek(0)
        remaining = info.size
        while remaining:
            block = source.read(min(remaining, 1024**2))
            if not block:
                raise ImportRejected("invalid_recording")
            destination.write(block)
            digest.update(block)
            remaining -= len(block)
        if source.read(1) or digest.hexdigest() != info.sha256:
            raise ImportRejected("invalid_recording")
        destination.flush()
        os.fsync(destination.fileno())
    return info


class RecordingImports:
    def __init__(self, state_dir: Path):
        self.state_dir = state_dir.resolve()
        self.root = self.state_dir / "imports"

    def _destination(self, peer_id: str, job_id: str) -> Path:
        if not valid(ENDPOINT_ID, peer_id) or not valid(TRANSFER_ID, job_id):
            raise ImportRejected("invalid_recording")
        destination = self.root / peer_id / job_id
        if destination.resolve() != destination:
            raise ImportRejected("storage_error")
        return destination

    def _media(self, peer_id: str, directory: Path, manifest: dict) -> dict:
        request = recording_request(manifest["request"])
        name, size = manifest["name"], manifest["size"]
        audio = directory / AUDIO
        if (
            request["id"] != directory.name
            or not isinstance(name, str)
            or type(size) is not int
            or audio.resolve() != audio
            or not audio.is_file()
            or audio.stat().st_size != size
        ):
            raise ImportRejected("storage_error")
        if request["context"] is not None:
            context = directory / CONTEXT
            if context.resolve() != context or not context.is_file():
                raise ImportRejected("storage_error")
        received_at = manifest.get("received_at_ms")
        peer_name = manifest.get("peer_name")
        return {
            "id": request["id"],
            "endpoint_id": peer_id,
            "name": name,
            "started_at_ms": request["started_at_ms"],
            "ended_at_ms": request["ended_at_ms"],
            "received_at_ms": received_at if type(received_at) is int and 0 < received_at <= MAX_TIMESTAMP else None,
            "peer_name": peer_name if isinstance(peer_name, str) else None,
            "size": size,
            "path": audio.relative_to(self.state_dir).as_posix(),
        }

    def prepare(self, peer_id: str, request: dict, peer_name: str | None = None) -> Path | None:
        """Validate a replay or stage a new recording. A staged directory is not yet published."""
        final = self._destination(peer_id, request["id"])
        if final.exists():
            manifest = _local_json(final / MANIFEST)
            self._media(peer_id, final, manifest)
            if manifest["request"] != request:
                raise ImportRejected("conflict")
            self._sync_published(peer_id)
            return None

        final.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        pending = Path(tempfile.mkdtemp(prefix=".pending-", dir=final.parent))
        try:
            inbox = self.state_dir / "received" / peer_id
            info = _copy_attachment(inbox, request["audio"], pending / AUDIO, audio=True)
            context = None
            if request["context"] is not None:
                context = _copy_attachment(inbox, request["context"], pending / CONTEXT, audio=False)
            with (pending / MANIFEST).open("x", encoding="utf-8") as manifest:
                json.dump({
                    "schema_version": 1,
                    "endpoint_id": peer_id,
                    "request": request, "name": info.name, "size": info.size,
                    "audio_sha256": info.sha256,
                    "context_sha256": context.sha256 if context is not None else None,
                    "received_at_ms": time.time_ns() // 1_000_000, "peer_name": peer_name,
                }, manifest, ensure_ascii=False)
                manifest.flush()
                os.fsync(manifest.fileno())
            _sync_directory(pending)
            return pending
        except BaseException:
            shutil.rmtree(pending, ignore_errors=True)
            raise

    def publish(self, peer_id: str, job_id: str, pending: Path) -> None:
        final = self._destination(peer_id, job_id)
        pending.rename(final)
        self._sync_published(peer_id)

    def _sync_published(self, peer_id: str) -> None:
        _sync_directory(self.root / peer_id)
        _sync_directory(self.root)
        _sync_directory(self.state_dir)

    def remove_interrupted(self) -> None:
        if not self.root.is_dir() or self.root.resolve() != self.root:
            return
        for peer in self.root.iterdir():
            if valid(ENDPOINT_ID, peer.name) and peer.is_dir() and peer.resolve() == peer:
                for pending in peer.glob(".pending-*"):
                    if pending.is_dir() and pending.resolve() == pending:
                        shutil.rmtree(pending, ignore_errors=True)

    def list(self, limit: int) -> list[dict]:
        if not self.root.is_dir() or self.root.resolve() != self.root:
            return []
        rows = []
        for peer in self.root.iterdir():
            if not valid(ENDPOINT_ID, peer.name) or not peer.is_dir() or peer.resolve() != peer:
                continue
            for directory in peer.iterdir():
                if not valid(TRANSFER_ID, directory.name) or directory.resolve() != directory:
                    continue
                try:
                    rows.append(self._media(peer.name, directory, _local_json(directory / MANIFEST)))
                except (ImportRejected, OSError, KeyError, TypeError, ValueError, AttributeError):
                    continue
        rows.sort(key=lambda row: (row["started_at_ms"], row["endpoint_id"], row["id"]), reverse=True)
        return rows[:limit]

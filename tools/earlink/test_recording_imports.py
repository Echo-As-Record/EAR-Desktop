import gzip
import hashlib
import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from earlink import FileInfo
from earlink.transfer import derived_file_id
from recording_imports import ImportRejected, RecordingImports, recording_request


PEER = "a" * 64
OTHER = "b" * 64
JOB = "c" * 32
AUDIO = b"\x00\x00\x00\x18ftypM4A " + bytes(36)
CONTEXT = gzip.compress(b'{"example":"synthetic"}\n')


class RecordingImportTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name).resolve()
        self.inbox = self.state / "received" / PEER
        self.store = RecordingImports(self.state)

    def received(self, name, data):
        digest = hashlib.sha256(data).hexdigest()
        file_id = derived_file_id(name, digest)
        directory = self.inbox / file_id
        (directory / "files").mkdir(parents=True)
        header = FileInfo(file_id, name, len(data), digest).frame()
        (directory / "metadata.json").write_text(json.dumps(header), encoding="utf-8")
        (directory / "files" / name).write_bytes(data)
        return file_id

    def request(self, audio, context=None):
        return recording_request({
            "id": JOB, "started_at_ms": 1_000, "ended_at_ms": 2_000, "audio": audio, "context": context,
        })

    def test_staged_files_publish_atomically_and_replay_without_inbox(self):
        audio = self.received("clip.m4a", AUDIO)
        context = self.received("clip.jsonl.gz", CONTEXT)
        request = self.request(audio, context)
        with patch("recording_imports.time.time_ns", return_value=3_000_000_000):
            pending = self.store.prepare(PEER, request, "Fixture Phone")
        self.assertEqual(self.store.list(100), [])
        self.store.publish(PEER, JOB, pending)
        shutil.rmtree(self.inbox)

        reloaded = RecordingImports(self.state)
        self.assertIsNone(reloaded.prepare(PEER, request))
        rows = reloaded.list(100)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0], {
            "id": JOB, "endpoint_id": PEER, "name": "clip.m4a", "size": len(AUDIO),
            "started_at_ms": 1_000, "ended_at_ms": 2_000, "path": f"imports/{PEER}/{JOB}/recording.m4a",
            "received_at_ms": 3_000, "peer_name": "Fixture Phone",
        })
        media = self.state / rows[0]["path"]
        self.assertEqual(media.read_bytes(), AUDIO)
        self.assertEqual(media.with_name("context.jsonl.gz").read_bytes(), CONTEXT)
        manifest = json.loads(media.with_name("recording.json").read_text())
        self.assertEqual(manifest["schema_version"], 1)
        self.assertEqual(manifest["endpoint_id"], PEER)
        self.assertEqual(manifest["request"], request)
        self.assertEqual(manifest["audio_sha256"], hashlib.sha256(AUDIO).hexdigest())
        self.assertEqual(manifest["context_sha256"], hashlib.sha256(CONTEXT).hexdigest())
        with self.assertRaisesRegex(ImportRejected, "conflict"):
            reloaded.prepare(PEER, {**request, "ended_at_ms": 3_000})

    def test_missing_or_other_peers_files_never_publish(self):
        audio = self.received("clip.m4a", AUDIO)
        request = self.request(audio, "d" * 32)
        with self.assertRaisesRegex(ImportRejected, "missing_files"):
            self.store.prepare(PEER, request)
        with self.assertRaisesRegex(ImportRejected, "missing_files"):
            self.store.prepare(OTHER, self.request(audio))
        self.assertEqual(self.store.list(100), [])
        self.assertEqual(list(self.store.root.glob("*/.pending-*")), [])

    def test_interrupted_import_is_cleaned_and_corrupt_attachment_is_rejected(self):
        audio = self.received("clip.m4a", AUDIO)
        pending = self.store.prepare(PEER, self.request(audio))
        self.assertTrue(pending.is_dir())
        reloaded = RecordingImports(self.state)
        reloaded.remove_interrupted()
        self.assertFalse(pending.exists())

        (self.inbox / audio / "files" / "clip.m4a").write_bytes(AUDIO[:-1] + b"x")
        with self.assertRaisesRegex(ImportRejected, "invalid_recording"):
            reloaded.prepare(PEER, self.request(audio))
        self.assertEqual(reloaded.list(100), [])


if __name__ == "__main__":
    unittest.main()

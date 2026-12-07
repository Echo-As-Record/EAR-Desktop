import asyncio
import unittest
from unittest.mock import patch

from relay_admission import MANAGED_RELAY_URL, _relay_healthy, check_admission, has_managed_admission, watch_admission


class RelayAdmissionTests(unittest.IsolatedAsyncioTestCase):
    def test_only_managed_relay_checks_admission(self):
        self.assertTrue(has_managed_admission(MANAGED_RELAY_URL))
        self.assertTrue(has_managed_admission("https://RELAY.MYTHLINK.CN:30000/"))
        for url in (None, "http://relay.mythlink.cn:30000", f"{MANAGED_RELAY_URL}/other", "https://other.test:30000"):
            self.assertFalse(has_managed_admission(url))

    async def test_healthy_unregistered_relay_leads_to_advisory_then_recovers(self):
        await self.check_recovery(True, "approval_pending")

    async def test_unreachable_relay_never_emits_approval_pending_then_recovers(self):
        await self.check_recovery(False, "unavailable")

    async def check_recovery(self, healthy, expected):
        connected = asyncio.Event()
        states = []

        def notify(state):
            states.append(state)
            if state == expected:
                connected.set()

        with patch("relay_admission._relay_healthy", return_value=healthy) as probe:
            await asyncio.wait_for(watch_admission(connected.wait, notify, interval=0.01), timeout=1)

        probe.assert_called_once()
        self.assertEqual(states, ["checking", expected, "online"])

    async def test_online_without_health_probe(self):
        connected = asyncio.Event()
        connected.set()
        states = []
        with patch("relay_admission._relay_healthy") as probe:
            await asyncio.wait_for(watch_admission(connected.wait, states.append), timeout=1)
        probe.assert_not_called()
        self.assertEqual(states, ["checking", "online"])

    async def test_manual_check_prefers_connection_established_during_health_probe(self):
        connected = asyncio.Event()
        wait = asyncio.wait

        async def skip_wait(tasks, *, timeout):
            return await wait(tasks, timeout=0)

        async def probe_health(_probe):
            connected.set()
            await asyncio.sleep(0)
            return True

        with (
            patch("relay_admission.asyncio.wait", side_effect=skip_wait),
            patch("relay_admission.asyncio.to_thread", side_effect=probe_health) as probe,
        ):
            self.assertEqual(await check_admission(connected.wait, managed=True), "online")
        probe.assert_awaited_once_with(_relay_healthy)

    async def test_shutdown_cancels_pending_online_wait(self):
        started = asyncio.Event()
        stopped = asyncio.Event()

        async def wait_online():
            started.set()
            try:
                await asyncio.Future()
            finally:
                stopped.set()

        states = []
        observer = asyncio.create_task(watch_admission(wait_online, states.append))
        await asyncio.wait_for(started.wait(), timeout=1)
        observer.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await observer
        self.assertTrue(stopped.is_set())
        self.assertEqual(states, ["checking"])

    def test_health_requires_expected_success_body_and_no_redirect(self):
        with patch("relay_admission.HTTPSConnection") as constructor:
            connection = constructor.return_value
            response = connection.getresponse.return_value
            response.status = 307
            self.assertFalse(_relay_healthy())
            response.read.assert_not_called()
            connection.request.assert_called_once_with("GET", "/healthz")
            response.status = 200
            response.read.return_value = b'{"status":"ok"}'
            self.assertTrue(_relay_healthy())
            response.read.return_value = b'{"status":"unauthorized"}'
            self.assertFalse(_relay_healthy())


if __name__ == "__main__":
    unittest.main()

"""B9.1 — cycle de vie des souscriptions IBKR, hors ligne.

Utilise le vrai Wrapper ib_async et l'observateur du pont. Aucune connexion.
"""
from __future__ import annotations

import pathlib
import socket
import sys
import time
import unittest
from datetime import datetime, timezone

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))


def _forbidden(*_args, **_kwargs):
    raise RuntimeError("network forbidden")


socket.socket.connect = _forbidden  # type: ignore[assignment]
socket.socket.connect_ex = _forbidden  # type: ignore[assignment]
socket.create_connection = _forbidden  # type: ignore[assignment]
socket.getaddrinfo = _forbidden  # type: ignore[assignment]

from ib_async import IB, Option  # noqa: E402

import test_ibkr_async_wheel_safe_aggressive as single  # noqa: E402


def _opt(strike, con_id, symbol="SOFI"):
    contract = Option(symbol, "20261211", strike, "P", "SMART", multiplier="100", currency="USD")
    contract.conId = con_id
    contract.localSymbol = f"{symbol}  261211P{int(strike * 1000):08d}"
    return contract


class SubscriptionReuseTest(unittest.TestCase):
    def setUp(self):
        self.ib = IB()
        self.requests = []
        self.cancels = []
        self.ib.client.reqMktData = lambda req_id, *_args: self.requests.append(req_id)
        self.ib.client.cancelMktData = lambda req_id: self.cancels.append(req_id)
        self.ib.sleep = lambda _seconds: None
        self.assertTrue(single._lotb_install_market_data_type_observer(self.ib, requested_type=1))
        single._lotb_begin_quote_window(self.ib, {}, requested_type=1)
        self._next_req = 100
        self._clock = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)

    def _req_id(self):
        self._next_req += 1
        return self._next_req

    def _subscribe(self, contract, req_id=None):
        req_id = self._req_id() if req_id is None else req_id
        self.ib.client.getReqId = lambda req_id=req_id: req_id
        return self.ib.reqMktData(contract), req_id

    def _packet(self, *messages):
        self._clock = self._clock.replace(microsecond=min(self._clock.microsecond + 1000, 999000))
        self.ib.wrapper.tcpDataArrived()
        self.ib.wrapper.lastTime = self._clock
        for message in messages:
            self.ib.client.decoder.interpret([str(field) for field in message])
        self.ib.wrapper.tcpDataProcessed()

    def _price(self, req_id, tick_type, value):
        return (1, 6, req_id, tick_type, value, 10, 0)

    def _prove(self, req_id, bid, ask, market_type=1, bid_tick=1, ask_tick=2):
        self._packet((58, 1, req_id, market_type), self._price(req_id, bid_tick, bid), self._price(req_id, ask_tick, ask))

    def _acquire(self, contract):
        ticker, kind = single._lotb_prepare_subscription(self.ib, contract, single.has_valid_option_quote)
        if ticker is None:
            ticker, _req = self._subscribe(contract)
            return ticker, "new"
        return ticker, kind

    def _observer(self):
        return self.ib.wrapper._lotbQuoteObserver

    def test_01_expected_move_contract_reused_as_safe(self):
        contract = _opt(13.0, 700004)
        ticker, kind = self._acquire(contract)
        self.assertEqual(kind, "new")
        req_id = self.requests[-1]
        self._prove(req_id, 0.09, 0.10)
        again, second = self._acquire(contract)
        self.assertIs(again, ticker)
        self.assertEqual(second, "reused")
        self.assertEqual(self.requests, [req_id])
        evidence = single._put_quotes(again, contract, "P")["quoteEvidence"]
        self.assertEqual(evidence["subscription"]["reqId"], req_id)
        self.assertEqual(evidence["priceEvents"]["bid"]["price"], 0.09)
        self.assertEqual(evidence["marketDataTypeObserved"], 1)

    def test_02_expected_move_contract_reused_as_aggressive(self):
        contract = _opt(14.0, 700014)
        ticker, _kind = self._acquire(contract)
        self._prove(self.requests[-1], 0.12, 0.14)
        again, kind = self._acquire(contract)
        self.assertIs(again, ticker)
        self.assertEqual(kind, "reused")
        self.assertEqual(len(self.requests), 1)

    def test_03_safe_equals_aggressive_one_subscription(self):
        contract = _opt(13.0, 700004)
        self._acquire(contract)
        self._prove(self.requests[-1], 0.09, 0.10)
        safe, safe_kind = self._acquire(contract)
        aggressive, aggressive_kind = self._acquire(contract)
        self.assertIs(safe, aggressive)
        self.assertEqual(safe_kind, "reused")
        self.assertEqual(aggressive_kind, "reused")
        self.assertEqual(len(self.requests), 1)
        safe_evidence = single._put_quotes(safe, contract, "P")["quoteEvidence"]
        aggressive_evidence = single._put_quotes(aggressive, contract, "P")["quoteEvidence"]
        self.assertEqual(safe_evidence["subscription"]["reqId"], aggressive_evidence["subscription"]["reqId"])
        self.assertEqual(safe_evidence["priceEvents"], aggressive_evidence["priceEvents"])

    def test_04_safe_differs_from_aggressive(self):
        safe = _opt(13.0, 700004)
        aggressive = _opt(13.5, 700005)
        safe_ticker, _kind = self._acquire(safe)
        aggressive_ticker, _kind = self._acquire(aggressive)
        self.assertIsNot(safe_ticker, aggressive_ticker)
        self._prove(self.requests[0], 0.09, 0.10)
        self._prove(self.requests[1], 0.15, 0.17)
        self.assertEqual(self._acquire(safe)[1], "reused")
        self.assertEqual(self._acquire(aggressive)[1], "reused")
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(single._lotb_quote_evidence(safe_ticker, safe)["priceEvents"]["bid"]["price"], 0.09)
        self.assertEqual(single._lotb_quote_evidence(aggressive_ticker, aggressive)["priceEvents"]["bid"]["price"], 0.15)

    def test_05_balanced_fallback_keeps_the_common_contract_evidence(self):
        contract = _opt(13.0, 700004)
        ticker, _kind = self._acquire(contract)
        self._prove(self.requests[-1], 0.09, 0.10)
        fallback, kind = self._acquire(contract)
        self.assertEqual(kind, "reused")
        evidence = single._put_quotes(fallback, contract, "P")["quoteEvidence"]
        self.assertEqual(evidence["subscription"]["generation"], single._lotb_quote_evidence(ticker)["subscription"]["generation"])
        self.assertEqual(evidence["priceEvents"]["ask"]["price"], 0.10)
        self.assertEqual(len(self.requests), 1)

    def test_06_active_proven_subscription_is_reused(self):
        contract = _opt(13.0, 700004)
        self._acquire(contract)
        self._prove(self.requests[-1], 0.09, 0.10)
        before = dict(self._observer().counters)
        _ticker, kind = self._acquire(contract)
        after = self._observer().counters
        self.assertEqual(kind, "reused")
        self.assertEqual(after["issued"], before["issued"])
        self.assertEqual(after["reused"], before["reused"] + 1)
        self.assertTrue(single.wait_for_quotes(self.ib, [_ticker], single.has_valid_option_quote, timeout_s=0.2, poll_ms=50))

    def test_07_new_subscription_without_callback_is_not_ready(self):
        contract = _opt(13.0, 700004)
        ticker, req_id = self._subscribe(contract)
        started = time.monotonic()
        ready = single.wait_for_quotes(self.ib, [ticker], single.has_valid_option_quote, timeout_s=0.05, poll_ms=50)
        self.assertFalse(ready)
        self.assertLess(time.monotonic() - started, 1.0)
        evidence = single._lotb_quote_evidence(ticker, contract)
        self.assertEqual(evidence["subscription"]["reqId"], req_id)
        self.assertEqual(evidence["priceEvents"], {})
        self.assertEqual(evidence["marketDataTypeCallbacks"], [])

    def test_08_old_req_events_do_not_prove_the_new_req(self):
        contract = _opt(13.0, 700004)
        _first, old_req = self._subscribe(contract)
        self._prove(old_req, 0.09, 0.10)
        ticker, new_req = self._subscribe(contract)
        self.assertNotEqual(new_req, old_req)
        self._packet(self._price(old_req, 1, 0.09), self._price(old_req, 2, 0.10), (58, 1, old_req, 1))
        ready = single.wait_for_quotes(self.ib, [ticker], single.has_valid_option_quote, timeout_s=0.05, poll_ms=50)
        evidence = single._put_quotes(ticker, contract, "P")["quoteEvidence"]
        self.assertFalse(ready)
        self.assertEqual(evidence["subscription"]["reqId"], new_req)
        self.assertEqual(evidence["priceEvents"], {})
        self.assertEqual(ticker.bid, 0.09)
        self.assertEqual(ticker.ask, 0.10)

    def test_09_incomplete_book_is_not_ready(self):
        contract = _opt(13.0, 700004)
        _first, old_req = self._subscribe(contract)
        self._prove(old_req, 0.09, 0.10)
        ticker, new_req = self._subscribe(contract)
        self._packet((58, 1, new_req, 1), self._price(new_req, 1, 0.09))
        ready = single.wait_for_quotes(self.ib, [ticker], single.has_valid_option_quote, timeout_s=0.05, poll_ms=50)
        evidence = single._lotb_quote_evidence(ticker, contract)
        self.assertFalse(ready)
        self.assertIn("bid", evidence["priceEvents"])
        self.assertNotIn("ask", evidence["priceEvents"])

    def test_10_complete_new_subscription_waits_for_its_own_events(self):
        contract = _opt(13.0, 700004)
        ticker, req_id = self._subscribe(contract)
        delivered = {"done": False}

        def _sleep(_seconds):
            if delivered["done"]:
                return None
            delivered["done"] = True
            self._prove(req_id, 0.09, 0.10)

        self.ib.sleep = _sleep
        started = time.monotonic()
        ready = single.wait_for_quotes(self.ib, [ticker], single.has_valid_option_quote, timeout_s=2.0, poll_ms=100)
        elapsed = time.monotonic() - started
        evidence = single._put_quotes(ticker, contract, "P")["quoteEvidence"]
        self.assertTrue(ready)
        self.assertLess(elapsed, 0.5)
        self.assertEqual(evidence["subscription"]["reqId"], req_id)
        self.assertEqual(list(evidence["priceEvents"]), ["bid", "ask"])
        self.assertEqual(evidence["marketDataTypeCallbacks"], [1])

    def test_11_delayed_invalid_and_crossed_quotes_are_not_relabeled_live(self):
        delayed = _opt(13.0, 700004)
        delayed_ticker, delayed_req = self._subscribe(delayed)
        self._prove(delayed_req, 0.09, 0.10, market_type=3, bid_tick=66, ask_tick=67)
        self.assertTrue(single.wait_for_quotes(self.ib, [delayed_ticker], single.has_valid_option_quote, timeout_s=0.2, poll_ms=50))
        delayed_evidence = single._lotb_quote_evidence(delayed_ticker, delayed)
        self.assertEqual(delayed_evidence["marketDataTypeObserved"], 3)
        self.assertEqual(delayed_evidence["marketDataTypeCallbacks"], [3])
        self.assertNotEqual(delayed_evidence["marketDataTypeObserved"], 1)

        crossed = _opt(12.5, 700012)
        crossed_ticker, crossed_req = self._subscribe(crossed)
        self._prove(crossed_req, 0.20, 0.10)
        self.assertFalse(single.has_valid_option_quote(crossed_ticker))
        self.assertFalse(single.wait_for_quotes(self.ib, [crossed_ticker], single.has_valid_option_quote, timeout_s=0.05, poll_ms=50))

        invalid = _opt(12.0, 700011)
        invalid_ticker, invalid_req = self._subscribe(invalid)
        self._packet((58, 1, invalid_req, 1), self._price(invalid_req, 1, -1), self._price(invalid_req, 2, 0.10))
        self.assertFalse(single.wait_for_quotes(self.ib, [invalid_ticker], single.has_valid_option_quote, timeout_s=0.05, poll_ms=50))

    def test_12_subscription_timeout_leaves_the_contract_unproven(self):
        contract = _opt(13.0, 700004)
        ticker, _req = self._subscribe(contract)
        self.assertFalse(single.wait_for_quotes(self.ib, [ticker], single.has_valid_option_quote, timeout_s=0.05, poll_ms=50))
        self.assertIsNone(single._lotb_quote_evidence(ticker, contract)["tickTime"])

    def test_13_cancel_then_new_subscription_does_not_inherit_evidence(self):
        contract = _opt(13.0, 700004)
        first, old_req = self._subscribe(contract)
        self._prove(old_req, 0.09, 0.10)
        self.assertTrue(self.ib.cancelMktData(contract))
        self.assertIsNone(single._lotb_quote_evidence(first, contract)["subscription"])
        ticker, kind = self._acquire(contract)
        self.assertEqual(kind, "new")
        self.assertIs(ticker, first)
        self.assertNotEqual(self.requests[-1], old_req)
        self.assertEqual(single._lotb_quote_evidence(ticker, contract)["priceEvents"], {})
        self.assertFalse(single.wait_for_quotes(self.ib, [ticker], single.has_valid_option_quote, timeout_s=0.05, poll_ms=50))
        new_req = self.requests[-1]
        self._prove(new_req, 0.11, 0.12)
        evidence = single._lotb_quote_evidence(ticker, contract)
        self.assertEqual(evidence["subscription"]["reqId"], new_req)
        self.assertEqual(evidence["priceEvents"]["bid"]["price"], 0.11)
        self.assertNotIn(old_req, [evidence["subscription"]["reqId"]])
        self.assertGreaterEqual(self._observer().counters["cancelled"], 1)

    def test_14_several_contracts_stay_isolated(self):
        contracts = [_opt(13.0, 700004), _opt(12.5, 700012), _opt(12.0, 700011)]
        tickers = []
        for contract in contracts:
            ticker, _kind = self._acquire(contract)
            tickers.append(ticker)
        self._prove(self.requests[0], 0.09, 0.10)
        self._prove(self.requests[1], 0.08, 0.09)
        self.assertFalse(single.wait_for_quotes(self.ib, tickers, single.has_valid_option_quote, timeout_s=0.05, poll_ms=50))
        self._prove(self.requests[2], 0.07, 0.08)
        self.assertTrue(single.wait_for_quotes(self.ib, tickers, single.has_valid_option_quote, timeout_s=0.2, poll_ms=50))
        prices = [single._lotb_quote_evidence(ticker)["priceEvents"]["bid"]["price"] for ticker in tickers]
        self.assertEqual(prices, [0.09, 0.08, 0.07])
        self.assertEqual(len(self.requests), 3)

    def test_15_delayed_off_hours_book_is_not_forced_live(self):
        contract = _opt(13.0, 700004)
        ticker, req_id = self._subscribe(contract)
        self._prove(req_id, 0.09, 0.10, market_type=2, bid_tick=1, ask_tick=2)
        evidence = single._put_quotes(ticker, contract, "P")["quoteEvidence"]
        self.assertEqual(evidence["marketDataTypeObserved"], 2)
        self.assertEqual(evidence["marketDataTypeRequested"], 1)
        self.assertEqual(evidence["priceEvents"]["bid"]["marketDataType"], 2)
        self.assertNotEqual(evidence["marketDataTypeObserved"], 1)

    def test_pending_subscription_is_not_replaced(self):
        contract = _opt(13.0, 700004)
        ticker, kind = self._acquire(contract)
        self.assertEqual(kind, "new")
        again, second = self._acquire(contract)
        self.assertIs(again, ticker)
        self.assertEqual(second, "kept")
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(single._lotb_quote_evidence(again, contract)["priceEvents"], {})

    def test_session_change_does_not_reuse_the_previous_generation(self):
        contract = _opt(13.0, 700004)
        self._acquire(contract)
        self._prove(self.requests[-1], 0.09, 0.10)
        single._lotb_begin_quote_window(self.ib, {}, requested_type=1)
        ticker, kind = self._acquire(contract)
        self.assertEqual(kind, "new")
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(single._lotb_quote_evidence(ticker, contract)["priceEvents"], {})

    def test_invalid_conid_is_not_reused(self):
        contract = _opt(13.0, 700004)
        self._acquire(contract)
        self._prove(self.requests[-1], 0.09, 0.10)
        bare = _opt(13.0, 700004)
        bare.conId = 0
        ticker, kind = single._lotb_prepare_subscription(self.ib, bare, single.has_valid_option_quote)
        self.assertIsNone(ticker)
        self.assertEqual(kind, "new")


if __name__ == "__main__":
    unittest.main()

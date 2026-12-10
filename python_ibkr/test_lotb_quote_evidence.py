"""Tests hors ligne — Lot B : preuve de cotation par contrat du pont IBKR.

Objets ib_async locaux uniquement (IB jamais connecté) ; toute connexion réseau
lève une exception. Vérifie que :
- le type de cotation provient du callback EWrapper.marketDataType réellement
  décodé, jamais de la valeur par défaut Ticker.marketDataType = 1 ;
- l'observateur est idempotent et n'altère pas le comportement d'ib_async ;
- la source du spot, la sous-source de l'IV et l'identité du contrat sont
  transmises telles qu'observées, absences explicites.
"""
from __future__ import annotations

import pathlib
import socket
import sys
import unittest
from datetime import datetime

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))


def _forbidden(*_args, **_kwargs):
    raise RuntimeError("network forbidden in Lot B offline tests")


socket.socket.connect = _forbidden  # type: ignore[assignment]
socket.socket.connect_ex = _forbidden  # type: ignore[assignment]
socket.create_connection = _forbidden  # type: ignore[assignment]
socket.getaddrinfo = _forbidden  # type: ignore[assignment]

from ib_async import IB, Option, Stock  # noqa: E402
from ib_async.ticker import Ticker  # noqa: E402

import test_ibkr_async_wheel_safe_aggressive as single  # noqa: E402


def _ticker_for(ib: IB, req_id: int, contract) -> Ticker:
    if not contract.conId:
        contract.conId = req_id + 10_000
    ib.client.getReqId = lambda: req_id
    return ib.reqMktData(contract)


class MarketDataTypeObserverTest(unittest.TestCase):
    def setUp(self):
        self.ib = IB()
        self.ib.client.reqMktData = lambda *_args: None
        self.ib.client.cancelMktData = lambda _req_id: None
        self.assertTrue(single._lotb_install_market_data_type_observer(self.ib, requested_type=1))

    def _decode_market_data_type(self, req_id: int, market_data_type: int):
        # Message TWS MARKET_DATA_TYPE (id 58) : [msgId, version, reqId, type].
        self.ib.client.decoder.interpret(["58", "1", str(req_id), str(market_data_type)])

    def _packet(self, second, *messages):
        self.ib.wrapper.tcpDataArrived()
        self.ib.wrapper.lastTime = datetime.fromisoformat(f"2026-12-09T18:00:{second:02d}+00:00")
        for message in messages:
            self.ib.client.decoder.interpret([str(field) for field in message])
        self.ib.wrapper.tcpDataProcessed()

    @staticmethod
    def _price(req_id, tick_type, value):
        return (1, 6, req_id, tick_type, value, 10, 0)

    def test_callback_decoded_is_recorded_per_ticker(self):
        tk = _ticker_for(self.ib, 7, Option("NVDA", "20261211", 100.0, "P", "SMART"))
        self._decode_market_data_type(7, 3)
        evidence = single._lotb_quote_evidence(tk)
        self.assertEqual(evidence["marketDataTypeCallbacks"], [3])
        self.assertEqual(evidence["marketDataTypeCallbackLast"], 3)
        # Comportement ib_async conservé : l'original met à jour le ticker.
        self.assertEqual(tk.marketDataType, 3)

    def test_default_ticker_type_one_is_not_a_callback(self):
        tk = _ticker_for(self.ib, 8, Option("NVDA", "20261211", 100.0, "P", "SMART"))
        evidence = single._lotb_quote_evidence(tk)
        self.assertEqual(tk.marketDataType, 1)  # valeur par défaut d'ib_async
        self.assertEqual(evidence["marketDataTypeTickerAttr"], 1)
        self.assertEqual(evidence["marketDataTypeCallbacks"], [])
        self.assertIsNone(evidence["marketDataTypeCallbackLast"])
        self.assertIsNone(evidence["tickTime"])

    def test_live_then_frozen_switch_keeps_order(self):
        tk = _ticker_for(self.ib, 9, Stock("NVDA", "SMART", "USD"))
        self._decode_market_data_type(9, 1)
        self._decode_market_data_type(9, 2)
        evidence = single._lotb_quote_evidence(tk)
        self.assertEqual(evidence["marketDataTypeCallbacks"], [1, 2])
        self.assertEqual(evidence["marketDataTypeCallbackLast"], 2)

    def test_observer_is_idempotent(self):
        self.assertTrue(single._lotb_install_market_data_type_observer(self.ib))
        tk = _ticker_for(self.ib, 10, Option("AMD", "20261211", 90.0, "P", "SMART"))
        self._decode_market_data_type(10, 1)
        self.assertEqual(single._lotb_quote_evidence(tk)["marketDataTypeCallbacks"], [1])

    def test_unknown_req_id_records_nothing(self):
        tk = _ticker_for(self.ib, 8, Stock("NVDA", "SMART", "USD"))
        self._decode_market_data_type(999, 1)
        self.assertEqual(single._lotb_quote_evidence(tk)["marketDataTypeCallbacks"], [])

    def test_other_ticker_callbacks_never_leak(self):
        a = _ticker_for(self.ib, 11, Option("AMD", "20261211", 90.0, "P", "SMART"))
        b = _ticker_for(self.ib, 12, Option("AMD", "20261211", 85.0, "P", "SMART"))
        self._decode_market_data_type(11, 3)
        self.assertEqual(single._lotb_quote_evidence(a)["marketDataTypeCallbacks"], [3])
        self.assertEqual(single._lotb_quote_evidence(b)["marketDataTypeCallbacks"], [])

    def test_nominal_live_book_records_events_and_request(self):
        tk = _ticker_for(self.ib, 15, Stock("NVDA", "SMART", "USD"))
        self._packet(1, (58, 1, 15, 1), self._price(15, 1, 9.8), self._price(15, 2, 10.2))
        ev = single._lotb_quote_evidence(tk)
        self.assertEqual(ev["schemaVersion"], 2)
        self.assertEqual(ev["marketDataTypeRequested"], 1)
        self.assertEqual(ev["marketDataTypeObserved"], 1)
        self.assertEqual(ev["subscription"]["reqId"], 15)
        self.assertEqual(ev["subscription"]["generation"], 1)
        self.assertEqual(ev["subscription"]["endedAt"], ev["readAt"])
        self.assertIsNone(ev["marketTimestamp"])
        for side in ("bid", "ask"):
            event = ev["priceEvents"][side]
            self.assertEqual(event["marketDataTypeSequence"], ev["marketDataTypeEvent"]["sequence"])
            self.assertGreater(event["sequence"], ev["marketDataTypeEvent"]["sequence"])
            self.assertEqual(event["price"], ev[side])

    def test_callback_after_quotes_does_not_prove_the_book(self):
        tk = _ticker_for(self.ib, 15, Stock("NVDA", "SMART", "USD"))
        self._packet(1, self._price(15, 1, 9.8), self._price(15, 2, 10.2))
        self._packet(2, (58, 1, 15, 1))
        ev = single._lotb_quote_evidence(tk)
        self.assertEqual(ev["marketDataTypeObserved"], 1)
        for side in ("bid", "ask"):
            event = ev["priceEvents"][side]
            self.assertLess(event["sequence"], ev["marketDataTypeEvent"]["sequence"])
            self.assertIsNone(event["marketDataType"])

    def test_delayed_book_requires_two_new_live_sides(self):
        tk = _ticker_for(self.ib, 15, Stock("NVDA", "SMART", "USD"))
        self._packet(1, (58, 1, 15, 3), self._price(15, 66, 9.8), self._price(15, 67, 10.2))
        self._packet(2, (58, 1, 15, 1), self._price(15, 1, 9.8))
        ev = single._lotb_quote_evidence(tk)
        self.assertEqual(ev["priceEvents"]["bid"]["marketDataType"], 1)
        self.assertEqual(ev["priceEvents"]["ask"]["marketDataType"], 3)
        self._packet(3, (58, 1, 15, 1), self._price(15, 2, 10.2))
        ev = single._lotb_quote_evidence(tk)
        for side in ("bid", "ask"):
            self.assertEqual(ev["priceEvents"][side]["marketDataTypeSequence"], ev["marketDataTypeEvent"]["sequence"])

    def test_packet_without_book_sides_never_refreshes_bid_or_ask(self):
        tk = _ticker_for(self.ib, 15, Stock("NVDA", "SMART", "USD"))
        self._packet(1, (58, 1, 15, 1), self._price(15, 1, 9.8), self._price(15, 2, 10.2))
        first = single._lotb_quote_evidence(tk)
        self._packet(3, self._price(15, 9, 10))
        final = single._lotb_quote_evidence(tk)
        self.assertEqual(tk.time.isoformat(), "2026-12-09T18:00:03+00:00")
        self.assertEqual(final["tickTime"], first["tickTime"])
        self.assertEqual(final["priceEvents"]["bid"], first["priceEvents"]["bid"])
        self.assertEqual(final["priceEvents"]["ask"], first["priceEvents"]["ask"])
        self.assertEqual(final["priceEvents"]["close"]["receivedAt"], "2026-12-09T18:00:03Z")

    def test_cancelled_request_and_reused_ticker_never_inherit_evidence(self):
        contract = Stock("NVDA", "SMART", "USD")
        first_ticker = _ticker_for(self.ib, 15, contract)
        self._packet(1, (58, 1, 15, 1), self._price(15, 1, 9.8), self._price(15, 2, 10.2))
        self.assertTrue(self.ib.cancelMktData(contract))
        self.assertIsNone(single._lotb_quote_evidence(first_ticker)["subscription"])
        ticker = _ticker_for(self.ib, 16, contract)
        self.assertIs(ticker, first_ticker)
        self.assertIs(self.ib.wrapper.reqId2Ticker[15], ticker)
        self._packet(3, (58, 1, 15, 1), self._price(15, 1, 7.5))
        ev = single._lotb_quote_evidence(ticker)
        self.assertEqual(ev["subscription"]["reqId"], 16)
        self.assertEqual(ev["subscription"]["generation"], 2)
        self.assertEqual(ev["priceEvents"], {})
        self.assertIsNone(ev["marketDataTypeObserved"])
        self._packet(4, (58, 1, 16, 3), self._price(16, 66, 9.8), self._price(16, 67, 10.2), (58, 1, 15, 1))
        self.assertEqual(single._lotb_quote_evidence(ticker)["marketDataTypeCallbacks"], [3])

    def test_identity_must_match_actual_request_even_with_same_conid(self):
        contract = Stock("NVDA", "SMART", "USD")
        ticker = _ticker_for(self.ib, 15, contract)
        other = Stock("AMD", "SMART", "USD", conId=contract.conId)
        self._packet(1, (58, 1, 15, 1), self._price(15, 1, 9.8), self._price(15, 2, 10.2))
        self.assertIsNone(single._lotb_quote_evidence(ticker, other)["subscription"])

    def test_wrapper_reset_invalidates_old_active_request_evidence(self):
        ticker = _ticker_for(self.ib, 15, Stock("NVDA", "SMART", "USD"))
        self._packet(1, (58, 1, 15, 1), self._price(15, 1, 9.8), self._price(15, 2, 10.2))
        self.assertIsNotNone(single._lotb_quote_evidence(ticker)["subscription"])
        self.ib.wrapper.reset()
        ev = single._lotb_quote_evidence(ticker)
        self.assertIsNone(ev["subscription"])
        self.assertEqual(ev["priceEvents"], {})


class EvidenceFieldsTest(unittest.TestCase):
    def test_contract_identity_is_copied_as_observed(self):
        contract = Option("NVDA", "20261211", 100.0, "P", "SMART", multiplier="100", currency="USD")
        contract.conId = 123456
        contract.localSymbol = "NVDA  261211P00100000"
        tk = Ticker(contract=contract)
        evidence = single._lotb_quote_evidence(tk, contract)
        ident = evidence["contract"]
        self.assertEqual(ident["conId"], 123456)
        self.assertEqual(ident["symbol"], "NVDA")
        self.assertEqual(ident["right"], "P")
        self.assertEqual(ident["strike"], 100.0)
        self.assertEqual(ident["expiration"], "20261211")
        self.assertEqual(ident["multiplier"], "100")
        self.assertEqual(evidence["tickTimeKind"], "client_receipt_local_clock")
        self.assertTrue(evidence["readAt"].endswith("Z"))

    def test_absent_quotes_stay_absent(self):
        tk = Ticker(contract=Stock("NVDA", "SMART", "USD"))
        evidence = single._lotb_quote_evidence(tk)
        self.assertIsNone(evidence["bid"])
        self.assertIsNone(evidence["ask"])
        self.assertIsNone(evidence["contract"]["conId"])

    def test_underlying_price_source_mirrors_pick(self):
        cases = [
            ((10.0, 10.2, 10.1, 9.0, 10.1), "marketPrice"),
            ((None, None, 10.1, 9.0, None), "last"),
            ((10.0, 10.2, None, 9.0, None), "mid"),
            ((None, None, None, 9.0, None), "close"),
            ((None, None, None, None, None), None),
        ]
        for args, expected in cases:
            with self.subTest(args=args):
                self.assertEqual(single._lotb_underlying_price_source(*args), expected)
                picked = single._pick_underlying_price(*args)
                if expected is None:
                    self.assertIsNone(picked)

    def test_implied_volatility_sub_source(self):
        class Greeks:
            def __init__(self, iv):
                self.impliedVol = iv

        class FakeTicker:
            def __init__(self, greeks=None, generic=None):
                self.modelGreeks = greeks
                self.impliedVolatility = generic

        self.assertEqual(single._lotb_implied_volatility_source(FakeTicker(Greeks(0.4), 0.5)), "modelGreeks.impliedVol")
        self.assertEqual(single._lotb_implied_volatility_source(FakeTicker(None, 0.5)), "ticker.impliedVolatility")
        self.assertIsNone(single._lotb_implied_volatility_source(FakeTicker(None, None)))
        fields = single._model_greeks_fields(FakeTicker(None, 0.5))
        # La valeur reste celle d'avant (repli générique) ; seule la sous-source est ajoutée.
        self.assertEqual(fields["impliedVolatility"], 0.5)
        self.assertEqual(fields["impliedVolatilitySource"], "ticker.impliedVolatility")

    def test_quote_window_uses_utc_clock(self):
        state = {}
        ib = IB()
        single._lotb_begin_quote_window(ib, state)
        window = single._lotb_quote_window(state)
        self.assertTrue(window["startedAt"].endswith("Z"))
        self.assertTrue(window["endedAt"] >= window["startedAt"])
        self.assertTrue(window["marketDataTypeObserverInstalled"])
        self.assertFalse(ib.isConnected())


if __name__ == "__main__":
    unittest.main()

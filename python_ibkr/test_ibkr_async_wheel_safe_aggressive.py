"""
Smoke test read-only IBKR: combine expected_move (Barchart-like 60/30/10) et
choix safe/agressif des puts pour la stratégie Wheel.
Aucun ordre, aucun placeOrder, aucun cancelOrder, aucun positions, aucun
accountSummary, aucun executions, aucun reqOpenOrders.
Connect strict avec StartupFetchNONE.
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
import traceback
from decimal import Decimal, ROUND_HALF_UP
from datetime import datetime, timezone

from ib_async import IB, Option, Stock
from ib_async.ib import StartupFetchNONE

from ibkr_strike_window_debug import log_strike_window_debug
from safe_spread_rescue import (
    attempt_safe_spread_rescue,
    build_safe_rescue_strike_window,
    is_safe_rejected_for_spread,
)

W_ATM = 0.60
W_S1 = 0.30
W_S2 = 0.10
MAX_STRIKE_ATTEMPTS = 10
MIN_PREMIUM_YIELD = 0.005
TWO_PHASE_DEFAULT_PUT_WINDOW = 10
# Descente progressive SAFE : nombre max de VRAIS contrats PUT qualifiés sondés
# (les strikes bruts invalides ne comptent pas). Surchargé par
# IBKR_TWO_PHASE_MAX_VALID_PUTS.
PROGRESSIVE_SAFE_SCAN_MAX_VALID_PUTS_DEFAULT = 20
# Garde-fous anti-illiquidité de la descente progressive SAFE : on stoppe la
# descente après N quotes consécutives inexploitables (bid absent / <= 0, ou
# bid/ask incohérent) et on borne le temps passé par ticker via un soft timeout
# interne, pour éviter le hard timeout batch (~30 s) sur les chaînes pauvres
# (ex. VG, WYNN : bids absents, asks larges). Surchargés par
# IBKR_PROGRESSIVE_SAFE_SCAN_UNUSABLE_STREAK /
# IBKR_PROGRESSIVE_SAFE_SCAN_SOFT_TIMEOUT_MS.
PROGRESSIVE_SAFE_SCAN_UNUSABLE_STREAK_LIMIT_DEFAULT = 3
PROGRESSIVE_SAFE_SCAN_SOFT_TIMEOUT_MS_DEFAULT = 24000

_PUT_ENRICHMENT_KEYS = (
    "conId",
    "localSymbol",
    "tradingClass",
    "exchange",
    "currency",
    "multiplier",
    "delta",
    "gamma",
    "theta",
    "vega",
    "modelPrice",
    "mark",
    "impliedVolatility",
    "volume",
    "optionVolume",
    "openInterest",
    "putOpenInterest",
    "callOpenInterest",
    "quoteTimestamp",
    "modelGreeksTimestamp",
    "modelGreeksSource",
    # LOTB-EVIDENCE-BEGIN
    "quoteEvidence",
    "impliedVolatilitySource",
    # LOTB-EVIDENCE-END
)


def _parse_bool(v: str | None, default: bool) -> bool:
    if v is None or str(v).strip() == "":
        return default
    return str(v).strip().lower() in ("1", "true", "yes", "on")


def _int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return int(str(raw).strip(), 10)
    except ValueError:
        return default


def _str_env(name: str, default: str) -> str:
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    return str(raw).strip()


def _ibkr_two_phase_enabled() -> bool:
    # TWO_PHASE par défaut ; NORMAL seulement si IBKR_TWO_PHASE_SCAN=0 (ou false/no/off).
    return _parse_bool(os.environ.get("IBKR_TWO_PHASE_SCAN"), True)


def _ibkr_quick_premium_gate_enabled() -> bool:
    # Quick premium gate : ON par défaut ; TWO_PHASE seulement (voir main).
    return _parse_bool(os.environ.get("IBKR_QUICK_PREMIUM_GATE"), True)


def _ibkr_progressive_safe_scan_enabled() -> bool:
    # Descente progressive SAFE : ON par défaut ; OFF si IBKR_PROGRESSIVE_SAFE_SCAN=0.
    # Actif seulement en TWO_PHASE (voir main).
    return _parse_bool(os.environ.get("IBKR_PROGRESSIVE_SAFE_SCAN"), True)


def _log_ibkr_progressive_safe_scan_config(
    enabled: bool,
    max_valid_puts: int,
    unusable_streak_limit: int | None = None,
    soft_timeout_ms: int | None = None,
) -> None:
    raw = os.environ.get("IBKR_PROGRESSIVE_SAFE_SCAN")
    if raw is None or str(raw).strip() == "":
        source = "default on, disable with IBKR_PROGRESSIVE_SAFE_SCAN=0"
    elif str(raw).strip() == "0":
        source = "explicit off, IBKR_PROGRESSIVE_SAFE_SCAN=0"
    elif str(raw).strip() == "1":
        source = "explicit on, IBKR_PROGRESSIVE_SAFE_SCAN=1"
    else:
        source = f"IBKR_PROGRESSIVE_SAFE_SCAN={str(raw).strip()}"
    state = "ON" if enabled else "OFF"
    print(
        f"IBKR progressive safe scan: {state} ({source}); maxValidPuts={max_valid_puts}"
        f"; unusableStreakLimit={unusable_streak_limit}; softTimeoutMs={soft_timeout_ms}",
        file=sys.stderr,
        flush=True,
    )


def _log_ibkr_quick_gate_config(enabled: bool) -> None:
    raw = os.environ.get("IBKR_QUICK_PREMIUM_GATE")
    if raw is None or str(raw).strip() == "":
        source = "default on, disable with IBKR_QUICK_PREMIUM_GATE=0"
    elif str(raw).strip() == "0":
        source = "explicit off, IBKR_QUICK_PREMIUM_GATE=0"
    elif str(raw).strip() == "1":
        source = "explicit on, IBKR_QUICK_PREMIUM_GATE=1"
    else:
        source = f"IBKR_QUICK_PREMIUM_GATE={str(raw).strip()}"
    state = "ON" if enabled else "OFF"
    print(f"IBKR quick premium gate: {state} ({source})", file=sys.stderr, flush=True)


def _log_ibkr_quick_gate(
    symbol: str,
    lower_bound: float,
    aggressive_strike: float | None,
    bid: float | None,
    min_premium: float,
    decision: str,
) -> None:
    print(
        "[IBKR QUICK GATE] "
        f"symbol={symbol} "
        f"lowerBound={lower_bound:g} "
        f"aggressiveStrike={aggressive_strike if aggressive_strike is not None else 'none'} "
        f"bid={bid if bid is not None else 'none'} "
        f"minPremium={min_premium:g} "
        f"decision={decision}",
        file=sys.stderr,
        flush=True,
    )


def _log_ibkr_two_phase_config(two_phase_enabled: bool, two_phase_put_window: int) -> None:
    raw = os.environ.get("IBKR_TWO_PHASE_SCAN")
    if raw is None or str(raw).strip() == "":
        source = "default, disable with IBKR_TWO_PHASE_SCAN=0"
    elif str(raw).strip() == "0":
        source = "explicit off, IBKR_TWO_PHASE_SCAN=0"
    elif str(raw).strip() == "1":
        source = "explicit, IBKR_TWO_PHASE_SCAN=1"
    else:
        source = f"IBKR_TWO_PHASE_SCAN={str(raw).strip()}"
    mode = "TWO_PHASE" if two_phase_enabled else "NORMAL"
    print(f"IBKR strike mode: {mode} ({source})", file=sys.stderr, flush=True)
    print(f"IBKR two phase put window: {two_phase_put_window}", file=sys.stderr, flush=True)


_FORENSIC_ATTACH_STATE = None


def _emit_json(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _emit(payload: dict) -> None:
    state = _FORENSIC_ATTACH_STATE
    if isinstance(payload, dict) and state is not None:
        try:
            _attach_forensic_trace(state, payload)
        except Exception as exc:
            payload["forensicTrace"] = {
                "schemaVersion": FORENSIC_TRACE_SCHEMA_VERSION,
                "error": f"forensic_trace_failed: {type(exc).__name__}",
            }
    _emit_json(payload)


def _safe_attr(obj, name: str):
    try:
        return getattr(obj, name, None)
    except Exception:
        return None


def _finite_number(value):
    if value is None:
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(n):
        return None
    if n < 0:
        return None
    return n


# ---------------------------------------------------------------------------
# R3 — trace forensic bornée (observabilité PURE : aucune requête supplémentaire,
# aucune décision financière). Conserve ce qui a réellement été demandé à IBKR
# et ce qui a réellement été observé sur les tickers, par contrat, avec les
# codes d'erreur IBKR reçus pendant le ticker. Les valeurs absentes restent
# absentes ; un vrai 0 reste 0 ; nan (non reçu) est classé "absent".
# ---------------------------------------------------------------------------
FORENSIC_TRACE_SCHEMA_VERSION = 1
FORENSIC_QUOTE_TRACE_MAX = 24
FORENSIC_ERROR_EVENTS_MAX = 30
_MARKET_DATA_TYPE_LABELS = {1: "live", 2: "frozen", 3: "delayed", 4: "delayed_frozen"}


def _json_number(value):
    """Nombre JSON-sûr tel que reçu (0 et négatifs conservés) ; None si absent/nan/non numérique."""
    if value is None or isinstance(value, bool):
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(n):
        return None
    return n


def _classify_quote_value(value) -> str:
    if value is None or isinstance(value, bool):
        return "absent"
    try:
        n = float(value)
    except (TypeError, ValueError):
        return "non_numeric"
    if not math.isfinite(n):
        return "absent"
    if n == 0:
        return "zero"
    if n < 0:
        return "negative"
    return "positive"


def _iso_or_none(value):
    if value is None:
        return None
    try:
        if isinstance(value, datetime):
            return value.isoformat()
        return str(value)
    except Exception:
        return None


def _contract_identity(contract) -> dict:
    strike = _json_number(_safe_attr(contract, "strike"))
    return {
        "conId": _safe_attr(contract, "conId") or None,
        "localSymbol": _safe_attr(contract, "localSymbol") or None,
        "secType": _safe_attr(contract, "secType") or None,
        "right": _safe_attr(contract, "right") or None,
        "strike": strike if strike and strike > 0 else None,
        "expiration": _safe_attr(contract, "lastTradeDateOrContractMonth") or None,
        "multiplier": _safe_attr(contract, "multiplier") or None,
        "exchange": _safe_attr(contract, "exchange") or None,
    }


def _new_forensic_state(started_at: float) -> dict:
    return {
        "startedAt": started_at,
        "entries": [],
        "droppedQuoteEntries": 0,
        "errorEvents": [],
        "droppedErrorEvents": 0,
        "ib": None,
        "ibkrCallMetrics": None,
        "seq": 0,
    }


def _forensic_elapsed_ms(state: dict) -> int:
    try:
        return int(round((time.monotonic() - float(state.get("startedAt") or 0.0)) * 1000))
    except Exception:
        return 0


def _forensic_record_request(state: dict, contract, ticker, option_kind) -> None:
    """Appelé après chaque reqMktData réellement émis. Borné ; au-delà, on compte seulement."""
    try:
        state["seq"] = int(state.get("seq", 0)) + 1
        if len(state["entries"]) >= FORENSIC_QUOTE_TRACE_MAX:
            state["droppedQuoteEntries"] = int(state.get("droppedQuoteEntries", 0)) + 1
            return
        state["entries"].append(
            {
                "seq": state["seq"],
                "stage": option_kind or "option",
                "requestedAtMs": _forensic_elapsed_ms(state),
                "identity": _contract_identity(contract),
                "ticker": ticker,
            }
        )
    except Exception:
        pass


def _make_ibkr_error_recorder(state: dict):
    def _on_ibkr_error(*args) -> None:
        try:
            req_id = args[0] if len(args) > 0 else None
            code = args[1] if len(args) > 1 else None
            text = args[2] if len(args) > 2 else None
            contract = args[3] if len(args) > 3 else None
            if len(state["errorEvents"]) >= FORENSIC_ERROR_EVENTS_MAX:
                state["droppedErrorEvents"] = int(state.get("droppedErrorEvents", 0)) + 1
                return
            event = {
                "atMs": _forensic_elapsed_ms(state),
                "reqId": req_id,
                "errorCode": code,
                "errorString": str(text)[:200] if text is not None else None,
            }
            if contract is not None:
                ident = _contract_identity(contract)
                event.update(
                    {
                        "conId": ident["conId"],
                        "localSymbol": ident["localSymbol"],
                        "secType": ident["secType"],
                        "strike": ident["strike"],
                        "right": ident["right"],
                    }
                )
            state["errorEvents"].append(event)
        except Exception:
            pass

    return _on_ibkr_error


def _forensic_reqid_lookup(ib) -> dict:
    """reqId -> ticker, uniquement si le wrapper l'expose réellement (sinon vide)."""
    try:
        wrapper = _safe_attr(ib, "wrapper")
        mapping = _safe_attr(wrapper, "reqId2Ticker")
        return dict(mapping) if isinstance(mapping, dict) else {}
    except Exception:
        return {}


def _ticker_observation(entry: dict, reqid_lookup: dict, observed_at_ms: int) -> dict:
    tk = entry.get("ticker")
    ident = entry.get("identity") or {}
    bid_raw = _safe_attr(tk, "bid")
    ask_raw = _safe_attr(tk, "ask")
    bid_status = _classify_quote_value(bid_raw)
    ask_status = _classify_quote_value(ask_raw)
    is_stock = (ident.get("secType") == "STK") or entry.get("stage") == "stock"
    if is_stock:
        usable = bool(has_valid_underlying_quote(tk)) if tk is not None else False
    else:
        usable = bool(has_valid_option_quote(tk)) if tk is not None else False
    unusable_reason = None
    if not usable:
        if bid_status in ("absent", "non_numeric", "zero", "negative"):
            unusable_reason = f"bid_{bid_status}"
        elif ask_status in ("absent", "non_numeric", "negative"):
            unusable_reason = f"ask_{ask_status}"
        else:
            b = _json_number(bid_raw)
            a = _json_number(ask_raw)
            unusable_reason = "ask_below_bid" if (a is not None and b is not None and a < b) else "quote_not_valid"
    req_id = None
    try:
        for rid, t in reqid_lookup.items():
            if t is tk:
                req_id = rid
                break
    except Exception:
        req_id = None
    mdt = _safe_attr(tk, "marketDataType")
    try:
        mdt_int = int(mdt) if mdt is not None else 0
    except Exception:
        mdt_int = 0
    return {
        "seq": entry.get("seq"),
        "stage": entry.get("stage"),
        **ident,
        "reqId": req_id,
        "requestedAtMs": entry.get("requestedAtMs"),
        "observedAtMs": observed_at_ms,
        "bidRaw": _json_number(bid_raw),
        "askRaw": _json_number(ask_raw),
        "bidSize": _json_number(_safe_attr(tk, "bidSize")),
        "askSize": _json_number(_safe_attr(tk, "askSize")),
        "last": _json_number(_safe_attr(tk, "last")),
        "close": _json_number(_safe_attr(tk, "close")),
        "bidStatus": bid_status,
        "askStatus": ask_status,
        "usable": usable,
        "unusableReason": unusable_reason,
        "tickTime": _iso_or_none(_safe_attr(tk, "time")),
        "marketDataTypeObserved": mdt_int if mdt_int > 0 else None,
        "marketDataTypeObservedLabel": _MARKET_DATA_TYPE_LABELS.get(mdt_int) if mdt_int > 0 else None,
    }


def _build_forensic_trace(state: dict) -> dict:
    observed_at_ms = _forensic_elapsed_ms(state)
    lookup = _forensic_reqid_lookup(state.get("ib"))
    quote_trace = [_ticker_observation(e, lookup, observed_at_ms) for e in state.get("entries", [])]
    types = sorted({q["marketDataTypeObserved"] for q in quote_trace if q.get("marketDataTypeObserved")})
    return {
        "schemaVersion": FORENSIC_TRACE_SCHEMA_VERSION,
        "quoteTrace": quote_trace,
        "quoteTraceCount": len(quote_trace) + int(state.get("droppedQuoteEntries", 0)),
        "quoteTraceTruncated": int(state.get("droppedQuoteEntries", 0)) > 0,
        "ibkrErrorEvents": list(state.get("errorEvents", [])),
        "ibkrErrorEventCount": len(state.get("errorEvents", [])) + int(state.get("droppedErrorEvents", 0)),
        "ibkrErrorEventsTruncated": int(state.get("droppedErrorEvents", 0)) > 0,
        "marketDataTypesObserved": types,
        "marketDataTypesObservedLabels": [_MARKET_DATA_TYPE_LABELS.get(t, str(t)) for t in types],
    }


def _attach_forensic_trace(state: dict, payload: dict) -> None:
    """Attache la trace forensic au payload, sans modifier ok/error/reason."""
    trace = _build_forensic_trace(state)
    payload["forensicTrace"] = trace
    types = trace.get("marketDataTypesObserved") or []
    if "marketDataTypeReceivedLabel" not in payload and "marketDataTypeReceived" not in payload:
        if len(types) == 1:
            payload["marketDataTypeReceived"] = types[0]
            payload["marketDataTypeReceivedLabel"] = _MARKET_DATA_TYPE_LABELS.get(types[0], str(types[0]))
        elif len(types) > 1:
            payload["marketDataTypeReceivedLabel"] = "mixed:" + ",".join(str(t) for t in types)
    metrics = state.get("ibkrCallMetrics")
    if isinstance(metrics, dict) and not isinstance(payload.get("ibkrCallMetrics"), dict):
        payload["ibkrCallMetrics"] = {**metrics, "durationMs": _forensic_elapsed_ms(state)}


def _make_emit_with_forensics(state: dict):
    def _emit_with_forensics(payload: dict) -> None:
        try:
            _attach_forensic_trace(state, payload)
        except Exception as exc:
            payload["forensicTrace"] = {
                "schemaVersion": FORENSIC_TRACE_SCHEMA_VERSION,
                "error": f"forensic_trace_failed: {type(exc).__name__}",
            }
        _emit_json(payload)

    return _emit_with_forensics
# LOTB-EVIDENCE-BEGIN
from weakref import WeakKeyDictionary, ref

QUOTE_EVIDENCE_SCHEMA_VERSION = 2
_LOTB_SUBSCRIPTIONS = WeakKeyDictionary()
_LOTB_PRICE_FIELDS = {
    1: "bid", 2: "ask", 4: "last", 9: "close",
    66: "bid", 67: "ask", 68: "last", 75: "close",
}


def _lotb_utc_now_iso() -> str:
    return _iso_timestamp(datetime.now(timezone.utc))


class _LotbQuoteObserver:
    """Captures the events consumed by ib_async while keeping its quote calculations intact."""

    def __init__(self, wrapper):
        self.wrapper = wrapper
        self.requested_type = None
        self.generation = 0
        self.sequence = 0
        self.session_id = 0
        self.counters = {"issued": 0, "reused": 0, "keptPending": 0, "cancelled": 0}
        self.start_ticker = wrapper.startTicker
        self.end_ticker = wrapper.endTicker
        self.price_size_tick = wrapper.priceSizeTick
        self.market_data_type = wrapper.marketDataType
        wrapper.startTicker = self.start
        wrapper.endTicker = self.end
        wrapper.priceSizeTick = self.price
        wrapper.marketDataType = self.data_type

    def start(self, reqId, contract, tickType):
        ticker = self.start_ticker(reqId, contract, tickType)
        if tickType == "mktData":
            try:
                ticker._lotbContract = contract
            except Exception:
                pass
            self.generation += 1
            self.counters["issued"] = int(self.counters.get("issued", 0)) + 1
            try:
                ticker._lotbGeneration = self.generation
            except Exception:
                pass
            _LOTB_SUBSCRIPTIONS[ticker] = {
                "observer": ref(self),
                "reqId": reqId,
                "generation": self.generation,
                "sessionId": self.session_id,
                "startedAt": _lotb_utc_now_iso(),
                "contract": _lotb_contract_identity(contract),
                "marketDataTypeRequested": self.requested_type,
                "typeEvent": None,
                "callbacks": [],
                "prices": {},
            }
        return ticker

    def end(self, ticker, tickType):
        req_id = self.end_ticker(ticker, tickType)
        if tickType == "mktData" and req_id:
            self.counters["cancelled"] = int(self.counters.get("cancelled", 0)) + 1
            _LOTB_SUBSCRIPTIONS.pop(ticker, None)
        return req_id

    def active(self, req_id):
        ticker = self.wrapper.reqId2Ticker.get(req_id)
        # ib_async may retain reqId2Ticker and reuse its Ticker after cancellation.
        if self.wrapper.ticker2ReqId["mktData"].get(ticker) != req_id:
            return None, None
        record = _LOTB_SUBSCRIPTIONS.get(ticker)
        if record is not None and record["reqId"] == req_id:
            return ticker, record
        return None, None

    def event(self):
        self.sequence += 1
        return {
            "receivedAt": _iso_timestamp(self.wrapper.lastTime),
            "sequence": self.sequence,
        }

    def data_type(self, reqId, marketDataId):
        self.market_data_type(reqId, marketDataId)
        _, record = self.active(reqId)
        if record is None:
            return
        callbacks = record["callbacks"]
        if not callbacks or callbacks[-1] != marketDataId:
            callbacks.append(marketDataId)
            record["typeEvent"] = {"type": marketDataId, **self.event()}

    def price(self, reqId, tickType, price, size):
        self.price_size_tick(reqId, tickType, price, size)
        field = _LOTB_PRICE_FIELDS.get(tickType)
        if field is None:
            return
        ticker, record = self.active(reqId)
        if record is not None:
            type_event = record["typeEvent"] or {}
            record["prices"][field] = {
                # Read the value applied by ib_async, including its empty bid/ask handling.
                "price": _json_number(_safe_attr(ticker, field)),
                "tickType": tickType,
                "marketDataType": type_event.get("type"),
                "marketDataTypeSequence": type_event.get("sequence"),
                **self.event(),
            }


def _lotb_install_market_data_type_observer(ib, requested_type=None) -> bool:
    wrapper = _safe_attr(ib, "wrapper")
    methods = ("startTicker", "endTicker", "marketDataType", "priceSizeTick")
    if not all(callable(_safe_attr(wrapper, method)) for method in methods):
        return False
    observer = _safe_attr(wrapper, "_lotbQuoteObserver")
    if observer is None:
        observer = _LotbQuoteObserver(wrapper)
        wrapper._lotbQuoteObserver = observer
    if requested_type is not None:
        observer.requested_type = requested_type
    return True


def _lotb_begin_quote_window(ib, state: dict, requested_type=None) -> None:
    try:
        state["lotbQuoteWindowStartedAt"] = _lotb_utc_now_iso()
        state["lotbObserverInstalled"] = _lotb_install_market_data_type_observer(ib, requested_type)
        observer = _safe_attr(_safe_attr(ib, "wrapper"), "_lotbQuoteObserver")
        if observer is not None:
            observer.session_id = int(getattr(observer, "session_id", 0)) + 1
    except Exception:
        pass


def _lotb_quote_window(state: dict) -> dict:
    return {
        "startedAt": (state or {}).get("lotbQuoteWindowStartedAt"),
        "endedAt": _lotb_utc_now_iso(),
        "clock": "python_local_utc",
        "marketDataTypeObserverInstalled": bool((state or {}).get("lotbObserverInstalled")),
    }


def _lotb_implied_volatility_source(ticker):
    """Même ordre de repli que _model_greeks_fields : sous-source de l'IV retenue."""
    greeks = _safe_attr(ticker, "modelGreeks")
    if _finite_number(_safe_attr(greeks, "impliedVol")) is not None:
        return "modelGreeks.impliedVol"
    if _finite_number(_safe_attr(greeks, "impliedVolatility")) is not None:
        return "modelGreeks.impliedVolatility"
    if _finite_number(_safe_attr(ticker, "impliedVolatility")) is not None:
        return "ticker.impliedVolatility"
    if _finite_number(_safe_attr(ticker, "impliedVol")) is not None:
        return "ticker.impliedVol"
    return None


def _lotb_underlying_price_source(bid, ask, last, close, market_price):
    """Source effective de _pick_underlying_price (market_price or last or mid or close)."""
    mid = (bid + ask) / 2 if bid is not None and ask is not None else None
    if market_price:
        return "marketPrice"
    if last:
        return "last"
    if mid:
        return "mid"
    if close:
        return "close"
    return None


def _lotb_underlying_price_input(ticker, source, bid, ask, last, market_price):
    if source != "marketPrice":
        return source
    has_book = _safe_attr(ticker, "hasBidAsk")
    if callable(has_book):
        if has_book() and bid is not None and ask is not None:
            if last is not None and bid <= last <= ask:
                return "last" if market_price == last else None
            return "mid" if market_price == (bid + ask) / 2 else None
        if market_price == last:
            return "last"
    return None


def _lotb_contract_identity(contract):
    strike = _json_number(_safe_attr(contract, "strike"))
    return {
        **_contract_fields(contract),
        "symbol": _clean_string(_safe_attr(contract, "symbol")),
        "secType": _clean_string(_safe_attr(contract, "secType")),
        "right": _clean_string(_safe_attr(contract, "right")),
        "strike": strike if strike is not None and strike > 0 else None,
        "expiration": _clean_string(_safe_attr(contract, "lastTradeDateOrContractMonth")),
    }


def _lotb_quote_evidence(ticker, contract=None) -> dict:
    """Instantané de preuve pris au moment où les valeurs de la jambe sont lues."""
    try:
        c = contract if contract is not None else _safe_attr(ticker, "contract")
        identity = _lotb_contract_identity(c)
        record = _LOTB_SUBSCRIPTIONS.get(ticker) if ticker is not None else None
        if record is not None:
            observer = record["observer"]()
            if (
                observer is None
                or observer.active(record["reqId"])[0] is not ticker
                or record["contract"] != identity
            ):
                record = None
        callbacks = list(record["callbacks"]) if record is not None else []
        type_event = record["typeEvent"] if record is not None else None
        price_events = dict(record["prices"]) if record is not None else {}
        last_book_event = max(
            (price_events[side] for side in ("bid", "ask") if side in price_events),
            key=lambda event: event["sequence"],
            default={},
        )
        read_at = _lotb_utc_now_iso()
        ticker_type = _safe_attr(ticker, "marketDataType")
        try:
            ticker_type = int(ticker_type) if ticker_type is not None else None
        except Exception:
            ticker_type = None
        return {
            "schemaVersion": QUOTE_EVIDENCE_SCHEMA_VERSION,
            "marketDataTypeCallbacks": callbacks,
            "marketDataTypeCallbackLast": callbacks[-1] if callbacks else None,
            "marketDataTypeTickerAttr": ticker_type,
            "marketDataTypeRequested": record["marketDataTypeRequested"] if record is not None else None,
            "marketDataTypeObserved": type_event["type"] if type_event is not None else None,
            "marketDataTypeEvent": type_event,
            "subscription": {
                "reqId": record["reqId"],
                "generation": record["generation"],
                "startedAt": record["startedAt"],
                "endedAt": read_at,
            } if record is not None else None,
            "priceEvents": price_events,
            "tickTime": last_book_event.get("receivedAt"),
            "tickTimeKind": "client_receipt_local_clock",
            "marketTimestamp": None,
            "readAt": read_at,
            "bid": _json_number(_safe_attr(ticker, "bid")),
            "ask": _json_number(_safe_attr(ticker, "ask")),
            "last": _json_number(_safe_attr(ticker, "last")),
            "close": _json_number(_safe_attr(ticker, "close")),
            "contract": identity,
        }
    except Exception as exc:
        return {
            "schemaVersion": QUOTE_EVIDENCE_SCHEMA_VERSION,
            "error": f"quote_evidence_failed: {type(exc).__name__}",
        }
# LOTB-EVIDENCE-END


def _finite_signed_number(value):
    if value is None:
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(n):
        return None
    return n


def _safe_int_or_none(value):
    if value is None:
        return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _clean_string(value):
    if value is None:
        return None
    s = str(value).strip()
    return s or None


def _iso_timestamp(value):
    if value is None:
        return None
    try:
        if isinstance(value, datetime):
            d = value
        elif isinstance(value, (int, float)) and math.isfinite(float(value)):
            raw = float(value)
            d = datetime.fromtimestamp(raw / 1000 if raw > 10_000_000_000 else raw, timezone.utc)
        else:
            s = str(value).strip()
            if not s:
                return None
            if s.endswith("Z"):
                s = s[:-1] + "+00:00"
            d = datetime.fromisoformat(s)
        if d.tzinfo is None:
            d = d.replace(tzinfo=timezone.utc)
        return d.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        return None


def _contract_fields(contract) -> dict:
    return {
        "conId": _safe_int_or_none(_safe_attr(contract, "conId")),
        "localSymbol": _clean_string(_safe_attr(contract, "localSymbol")),
        "tradingClass": _clean_string(_safe_attr(contract, "tradingClass")),
        "exchange": _clean_string(_safe_attr(contract, "exchange")),
        "currency": _clean_string(_safe_attr(contract, "currency")),
        "multiplier": _clean_string(_safe_attr(contract, "multiplier")),
    }


def _model_greeks_fields(ticker) -> dict:
    greeks = _safe_attr(ticker, "modelGreeks")
    implied_vol = _finite_number(_safe_attr(greeks, "impliedVol"))
    if implied_vol is None:
        implied_vol = _finite_number(_safe_attr(greeks, "impliedVolatility"))
    if implied_vol is None:
        implied_vol = _finite_number(_safe_attr(ticker, "impliedVolatility"))
    if implied_vol is None:
        implied_vol = _finite_number(_safe_attr(ticker, "impliedVol"))

    model_price = _finite_number(_safe_attr(greeks, "optPrice"))
    if model_price is None:
        model_price = _finite_number(_safe_attr(greeks, "modelPrice"))

    model_timestamp = (
        _iso_timestamp(_safe_attr(greeks, "time"))
        or _iso_timestamp(_safe_attr(greeks, "timestamp"))
        or _iso_timestamp(_safe_attr(greeks, "lastUpdate"))
    )
    has_model_greeks = any(
        value is not None
        for value in (
            implied_vol,
            _finite_signed_number(_safe_attr(greeks, "delta")),
            _finite_signed_number(_safe_attr(greeks, "gamma")),
            _finite_signed_number(_safe_attr(greeks, "theta")),
            _finite_signed_number(_safe_attr(greeks, "vega")),
            model_price,
        )
    )

    return {
        "impliedVolatility": implied_vol,
        "delta": _finite_signed_number(_safe_attr(greeks, "delta")),
        "gamma": _finite_signed_number(_safe_attr(greeks, "gamma")),
        "theta": _finite_signed_number(_safe_attr(greeks, "theta")),
        "vega": _finite_signed_number(_safe_attr(greeks, "vega")),
        "modelPrice": model_price,
        "modelGreeksTimestamp": model_timestamp,
        "modelGreeksSource": "modelGreeks" if has_model_greeks else None,
        # LOTB-EVIDENCE-BEGIN
        "impliedVolatilitySource": _lotb_implied_volatility_source(ticker),
        # LOTB-EVIDENCE-END
    }


def _option_liquidity_fields(ticker, right: str) -> dict:
    right_u = str(right or "").upper()
    volume = None
    open_interest = None
    if right_u == "P":
        volume = _finite_number(_safe_attr(ticker, "putVolume"))
        open_interest = _finite_number(_safe_attr(ticker, "putOpenInterest"))
    elif right_u == "C":
        volume = _finite_number(_safe_attr(ticker, "callVolume"))
        open_interest = _finite_number(_safe_attr(ticker, "callOpenInterest"))
    if volume is None:
        volume = (
            _finite_number(_safe_attr(ticker, "optionVolume"))
            or _finite_number(_safe_attr(ticker, "volume"))
        )
    if open_interest is None:
        open_interest = (
            _finite_number(_safe_attr(ticker, "openInterest"))
            or _finite_number(_safe_attr(ticker, "optOpenInterest"))
        )
    return {
        "volume": volume,
        "optionVolume": volume,
        "openInterest": open_interest,
        "putOpenInterest": _finite_number(_safe_attr(ticker, "putOpenInterest")),
        "callOpenInterest": _finite_number(_safe_attr(ticker, "callOpenInterest")),
    }


def _option_enrichment_fields(ticker, contract, right: str) -> dict:
    mark = _finite_number(_safe_attr(ticker, "markPrice"))
    return {
        **_contract_fields(contract),
        **_model_greeks_fields(ticker),
        **_option_liquidity_fields(ticker, right),
        "mark": mark,
        "quoteTimestamp": _iso_timestamp(_safe_attr(ticker, "time")),
        # LOTB-EVIDENCE-BEGIN
        "quoteEvidence": _lotb_quote_evidence(ticker, contract),
        # LOTB-EVIDENCE-END
    }


def _round_money_half_up(value: float | int | str) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _extract_market_price(ticker):
    market_price_attr = _safe_attr(ticker, "marketPrice")
    if callable(market_price_attr):
        try:
            return _finite_number(market_price_attr())
        except Exception:
            return None
    return _finite_number(market_price_attr)


def _normalize_expiration(x) -> str:
    s = str(x).strip()
    if len(s) == 8 and s.isdigit():
        return s
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y%m%d"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y%m%d")
        except ValueError:
            continue
    return s


def _normalize_expirations(raw) -> list[str]:
    if raw is None:
        return []
    items = [raw] if isinstance(raw, (str, bytes)) else list(raw)
    out = []
    for item in items:
        e = _normalize_expiration(item)
        if e and e not in out:
            out.append(e)
    return sorted(out)


def _normalize_strikes(raw) -> list[float]:
    if raw is None:
        return []
    items = [raw] if isinstance(raw, (str, int, float)) else list(raw)
    out = []
    for item in items:
        n = _finite_number(item)
        if n is not None:
            out.append(n)
    return sorted(set(out))


def _pick_underlying_price(bid, ask, last, close, market_price):
    mid = (bid + ask) / 2 if bid is not None and ask is not None else None
    return market_price or last or mid or close


def _pick_chain(chains, symbol: str):
    if not chains:
        return None
    upper_symbol = symbol.upper()

    def _norm(v):
        return str(v or "").strip().upper()

    preferred = []
    fallback = []
    fallback_any = []
    for c in chains:
        ex = _norm(_safe_attr(c, "exchange"))
        tc = _norm(_safe_attr(c, "tradingClass"))
        mult = str(_safe_attr(c, "multiplier") or "").strip()
        is_sym = tc == upper_symbol
        is_100 = mult == "100"
        if ex == "SMART" and is_sym and is_100:
            preferred.append(c)
        elif is_sym and is_100:
            fallback.append(c)
        elif is_sym:
            fallback_any.append(c)
    if preferred:
        return preferred[0]
    if fallback:
        return fallback[0]
    if fallback_any:
        return fallback_any[0]
    return chains[0]


def _pick_expiration(expirations: list[str], requested: str | None):
    if not expirations:
        return None, False
    if requested:
        req = _normalize_expiration(requested)
        if req in expirations:
            return req, True
    today = datetime.now(timezone.utc).date()
    parsed = []
    for e in expirations:
        try:
            parsed.append((datetime.strptime(e, "%Y%m%d").date(), e))
        except ValueError:
            continue
    future = [p for p in parsed if p[0] >= today]
    if future:
        future.sort(key=lambda x: x[0])
        return future[0][1], False
    return expirations[0], False


def _conservative_premium(bid, ask, last, close) -> tuple[float | None, str | None]:
    """Pour les legs du expected move : mid si bid+ask valides, sinon last, bid, close."""
    if bid is not None and ask is not None and ask >= bid and bid > 0:
        return (bid + ask) / 2, "mid"
    if last is not None and last > 0:
        return last, "last"
    if bid is not None and bid > 0:
        return bid, "bid"
    if close is not None and close > 0:
        return close, "close"
    return None, None


def _leg_quotes(ticker) -> dict:
    bid = _finite_number(_safe_attr(ticker, "bid"))
    ask = _finite_number(_safe_attr(ticker, "ask"))
    last = _finite_number(_safe_attr(ticker, "last"))
    close = _finite_number(_safe_attr(ticker, "close"))
    if bid is not None and ask is not None:
        mid = (bid + ask) / 2
    else:
        mid = None
    spread = (ask - bid) if bid is not None and ask is not None else None
    spread_pct = (spread / mid) if (spread is not None and mid and mid > 0) else None
    prime_used, reason = _conservative_premium(bid, ask, last, close)
    return {
        "bid": bid,
        "ask": ask,
        "last": last,
        "close": close,
        "mid": mid,
        "spread": spread,
        "spreadPct": spread_pct,
        "primeUsed": prime_used,
        "primeReason": reason,
        # LOTB-EVIDENCE-BEGIN
        "quoteEvidence": _lotb_quote_evidence(ticker, getattr(ticker, "_lotbContract", None)),
        # LOTB-EVIDENCE-END
    }


def _put_quotes(ticker, contract=None, right: str = "P") -> dict:
    """Pour les puts wheel: primeUsed = bid (conservateur). Pas d'autre fallback."""
    bid = _finite_number(_safe_attr(ticker, "bid"))
    ask = _finite_number(_safe_attr(ticker, "ask"))
    last = _finite_number(_safe_attr(ticker, "last"))
    close = _finite_number(_safe_attr(ticker, "close"))
    if bid is not None and ask is not None:
        mid = (bid + ask) / 2
    else:
        mid = None
    spread = (ask - bid) if bid is not None and ask is not None else None
    spread_pct = (spread / mid) if (spread is not None and mid and mid > 0) else None
    return {
        "bid": bid,
        "ask": ask,
        "last": last,
        "close": close,
        "mid": mid,
        "spread": spread,
        "spreadPct": spread_pct,
        "primeUsed": bid,
        **_option_enrichment_fields(ticker, contract, right),
    }


def has_valid_underlying_quote(ticker) -> bool:
    bid = _finite_number(_safe_attr(ticker, "bid"))
    ask = _finite_number(_safe_attr(ticker, "ask"))
    last = _finite_number(_safe_attr(ticker, "last"))
    close = _finite_number(_safe_attr(ticker, "close"))
    market_price = _extract_market_price(ticker)
    return _pick_underlying_price(bid, ask, last, close, market_price) is not None


def has_valid_option_quote(ticker) -> bool:
    bid = _finite_number(_safe_attr(ticker, "bid"))
    ask = _finite_number(_safe_attr(ticker, "ask"))
    if bid is None or ask is None:
        return False
    if ask < bid:
        return False
    mid = (bid + ask) / 2
    return mid > 0


# LOTB-EVIDENCE-BEGIN
def _lotb_same_price(left, right) -> bool:
    if left is None or right is None:
        return left is None and right is None
    try:
        return math.isclose(float(left), float(right), rel_tol=0.0, abs_tol=1e-9)
    except (TypeError, ValueError):
        return False


def _lotb_required_event_fields(ticker, validator):
    """Champs dont la preuve doit venir de la souscription courante.

    Le carnet déjà présent sur un Ticker partagé ne suffit pas.
    """
    if validator is has_valid_underlying_quote:
        bid = _finite_number(_safe_attr(ticker, "bid"))
        ask = _finite_number(_safe_attr(ticker, "ask"))
        last = _finite_number(_safe_attr(ticker, "last"))
        close = _finite_number(_safe_attr(ticker, "close"))
        market_price = _extract_market_price(ticker)
        source = _lotb_underlying_price_source(bid, ask, last, close, market_price)
        if source == "marketPrice":
            mapped = _lotb_underlying_price_input(ticker, source, bid, ask, last, market_price)
            if mapped == "mid":
                return ("bid", "ask")
            if mapped == "last":
                return ("last",)
            return None
        if source == "last":
            return ("last",)
        if source == "mid":
            return ("bid", "ask")
        if source == "close":
            return ("close",)
        return None
    return ("bid", "ask")


def _lotb_events_prove_quote(ticker, record, validator) -> bool:
    """Vrai seulement si le validateur passe ET si ses champs sont des événements de ce dossier."""
    try:
        if not validator(ticker):
            return False
    except Exception:
        return False
    fields = _lotb_required_event_fields(ticker, validator)
    if not fields:
        return False
    prices = record.get("prices") or {}
    for field in fields:
        event = prices.get(field)
        if not isinstance(event, dict):
            return False
        if not _lotb_same_price(event.get("price"), _json_number(_safe_attr(ticker, field))):
            return False
    return True


def _lotb_record_is_current(ib, ticker, record, contract=None) -> bool:
    """Souscription encore active, même session, même génération, même contrat."""
    if ticker is None or not isinstance(record, dict):
        return False
    observer_ref = record.get("observer")
    observer = observer_ref() if callable(observer_ref) else None
    current = _safe_attr(_safe_attr(ib, "wrapper"), "_lotbQuoteObserver")
    if observer is None or current is None or observer is not current:
        return False
    if record.get("sessionId") != getattr(observer, "session_id", None):
        return False
    if observer.active(record.get("reqId"))[0] is not ticker:
        return False
    generation = record.get("generation")
    if not isinstance(generation, int) or generation <= 0:
        return False
    if generation != getattr(ticker, "_lotbGeneration", None):
        return False
    if contract is not None:
        identity = _lotb_contract_identity(contract)
        if record.get("contract") != identity:
            return False
        con_id = identity.get("conId")
        if not isinstance(con_id, int) or con_id <= 0:
            return False
    return True


def _lotb_lookup_ticker(ib, contract):
    tickers = _safe_attr(_safe_attr(ib, "wrapper"), "tickers")
    if not isinstance(tickers, dict):
        return None
    try:
        return tickers.get(hash(contract))
    except Exception:
        return None


def _lotb_prepare_subscription(ib, contract, validator):
    """Réutilise la souscription vivante du même contrat, ou demande une nouvelle.

    Retour ``(ticker, "reused"|"kept")`` si aucun nouvel ``reqMktData`` ne doit partir.
    ``reused`` : les événements de cette génération satisfont déjà le contrôle existant.
    ``kept`` : la souscription est active, mais sa preuve n'est pas encore suffisante.
    Les anciennes valeurs du Ticker ne sont jamais recopiées vers un nouveau reqId.
    """
    observer = _safe_attr(_safe_attr(ib, "wrapper"), "_lotbQuoteObserver")
    if observer is None:
        return None, "new"
    ticker = _lotb_lookup_ticker(ib, contract)
    record = _LOTB_SUBSCRIPTIONS.get(ticker) if ticker is not None else None
    if not _lotb_record_is_current(ib, ticker, record, contract):
        return None, "new"
    kind = "reused" if _lotb_events_prove_quote(ticker, record, validator) else "kept"
    key = "reused" if kind == "reused" else "keptPending"
    observer.counters[key] = int(observer.counters.get(key, 0)) + 1
    return ticker, kind


def _lotb_wait_ready(ib, ticker, validator) -> bool:
    observer = _safe_attr(_safe_attr(ib, "wrapper"), "_lotbQuoteObserver")
    try:
        valid = bool(validator(ticker))
    except Exception:
        return False
    if observer is None:
        return valid
    record = _LOTB_SUBSCRIPTIONS.get(ticker)
    if not _lotb_record_is_current(ib, ticker, record, None):
        return False
    return _lotb_events_prove_quote(ticker, record, validator)


def _lotb_wait_for_subscription_events(ib, tickers, validator, timeout_s, poll_ms=100) -> bool:
    valid_tickers = [tk for tk in list(tickers or []) if tk is not None]
    if not valid_tickers:
        return True
    deadline = time.monotonic() + max(0.0, float(timeout_s or 0))
    poll_s = max(0.05, float(poll_ms) / 1000.0)
    while True:
        try:
            if all(_lotb_wait_ready(ib, tk, validator) for tk in valid_tickers):
                return True
        except Exception:
            pass
        if time.monotonic() >= deadline:
            return False
        ib.sleep(poll_s)
# LOTB-EVIDENCE-END
def wait_for_quotes(ib, tickers, validator, timeout_s, poll_ms=100) -> bool:
    # LOTB-EVIDENCE-BEGIN
    return _lotb_wait_for_subscription_events(ib, tickers, validator, timeout_s, poll_ms)
    # LOTB-EVIDENCE-END
    valid_tickers = [tk for tk in list(tickers or []) if tk is not None]
    if not valid_tickers:
        return True
    deadline = time.monotonic() + max(0.0, float(timeout_s or 0))
    poll_s = max(0.05, float(poll_ms) / 1000.0)
    while True:
        try:
            if all(bool(validator(tk)) for tk in valid_tickers):
                return True
        except Exception:
            pass
        if time.monotonic() >= deadline:
            return False
        ib.sleep(poll_s)


def cancel_market_data_safe(ib, contracts) -> None:
    seen = set()
    for contract in list(contracts or []):
        if contract is None:
            continue
        cid = _safe_attr(contract, "conId")
        key = (
            cid,
            _safe_attr(contract, "localSymbol"),
            _safe_attr(contract, "secType"),
            _safe_attr(contract, "strike"),
        )
        if key in seen:
            continue
        seen.add(key)
        try:
            ib.cancelMktData(contract)
        except Exception:
            pass


def _nearest_atm_index(strikes: list[float], price: float) -> int:
    if not strikes:
        return 0
    return min(range(len(strikes)), key=lambda i: abs(strikes[i] - price))


def _bounded_index(i: int, lo: int, hi: int) -> int:
    return max(lo, min(hi, i))


def _find_leg_with_fallback(
    strikes: list[float],
    target_index: int,
    right: str,
    one_option_fn,
    max_attempts: int = MAX_STRIKE_ATTEMPTS,
):
    if not strikes:
        return None, None, [], 0
    n = len(strikes)
    target_index = _bounded_index(int(target_index), 0, n - 1)
    attempted_indices: list[int] = []
    attempts = 0

    def _try(idx: int):
        nonlocal attempts
        if idx < 0 or idx >= n or idx in attempted_indices or attempts >= max_attempts:
            return None
        attempted_indices.append(idx)
        attempts += 1
        st = strikes[idx]
        qc = one_option_fn(st, right)
        if qc is not None:
            return st, qc
        return None

    first = _try(target_index)
    if first is not None:
        attempted = [strikes[i] for i in attempted_indices]
        return first[0], first[1], attempted, attempts

    step = 1
    while attempts < max_attempts and len(attempted_indices) < n:
        left = target_index - step
        right_idx = target_index + step
        if left >= 0:
            got = _try(left)
            if got is not None:
                attempted = [strikes[i] for i in attempted_indices]
                return got[0], got[1], attempted, attempts
        if right_idx < n:
            got = _try(right_idx)
            if got is not None:
                attempted = [strikes[i] for i in attempted_indices]
                return got[0], got[1], attempted, attempts
        if left < 0 and right_idx >= n:
            break
        step += 1

    attempted = [strikes[i] for i in attempted_indices]
    return None, None, attempted, attempts


def main() -> int:
    global _FORENSIC_ATTACH_STATE
    wheel_dev_scan = _parse_bool(os.environ.get("WHEEL_DEV_SCAN"), False)
    if wheel_dev_scan:
        print("[WHEEL_DEV_SCAN] enabled=true", file=sys.stderr, flush=True)

    def _ibkr_dev_log(sym: str, message: str) -> None:
        if wheel_dev_scan:
            print(f"[IBKR_DEV] {sym} {message}", file=sys.stderr, flush=True)

    def _apply_dev_overlay(
        payload: dict,
        *,
        incomplete_md: bool,
        dev_display: bool,
        sym_hint: str,
        log_suffix: str = "",
    ) -> dict:
        if not wheel_dev_scan:
            return payload
        p = dict(payload)
        p["devScanEnabled"] = True
        p["dataTradable"] = False
        if dev_display:
            p["ibkrDevDisplay"] = True
        if incomplete_md:
            p["devIncompleteMarketData"] = True
            w = "DEV: données IBKR incomplètes"
            warns = list(p.get("warnings") or [])
            if w not in warns:
                warns.append(w)
            p["warnings"] = warns
            qraw = p.get("qualityReasons")
            qr = list(qraw) if isinstance(qraw, list) else ([] if qraw is None else [str(qraw)])
            if w not in qr:
                qr.append(w)
            p["qualityReasons"] = qr
            reason = (
                log_suffix.strip()
                or str(p.get("error") or p.get("reason") or "").strip()
                or "incomplete_md"
            )
            _ibkr_dev_log(sym_hint or "?", f"incomplete market data, displaying for dev only reason={reason}")
        return p

    started_at = time.monotonic()
    host = _str_env("IBKR_HOST", "127.0.0.1")
    port = _int_env("IBKR_PORT", 4002)
    client_id = _int_env("IBKR_CLIENT_ID", 213)
    read_only = _parse_bool(os.environ.get("IBKR_READ_ONLY"), True)
    market_data_type = _int_env("IBKR_MARKET_DATA_TYPE", 2)
    symbol = _str_env("IBKR_SYMBOL", "NVDA").upper()
    exchange = _str_env("IBKR_EXCHANGE", "SMART").upper()
    currency = _str_env("IBKR_CURRENCY", "USD").upper()
    option_params_exchange = os.environ.get("IBKR_OPTION_PARAMS_EXCHANGE", "")
    if option_params_exchange is None:
        option_params_exchange = ""
    option_params_exchange = str(option_params_exchange).strip().upper()
    right = _str_env("IBKR_OPTION_RIGHT", "P").upper()
    max_strikes_env = max(1, _int_env("IBKR_MAX_STRIKES", 20))
    max_strikes = max(20, max_strikes_env)
    two_phase_enabled = _ibkr_two_phase_enabled()
    quick_premium_gate_enabled = _ibkr_quick_premium_gate_enabled()
    progressive_safe_scan_enabled = _ibkr_progressive_safe_scan_enabled()
    two_phase_put_window = max(
        1, _int_env("IBKR_TWO_PHASE_PUT_WINDOW", TWO_PHASE_DEFAULT_PUT_WINDOW)
    )
    max_valid_puts_to_probe = max(
        1,
        _int_env(
            "IBKR_TWO_PHASE_MAX_VALID_PUTS",
            PROGRESSIVE_SAFE_SCAN_MAX_VALID_PUTS_DEFAULT,
        ),
    )
    # Garde-fous anti-illiquidité (consécutifs + soft timeout) ; voir constantes.
    safe_scan_unusable_streak_limit = max(
        1,
        _int_env(
            "IBKR_PROGRESSIVE_SAFE_SCAN_UNUSABLE_STREAK",
            PROGRESSIVE_SAFE_SCAN_UNUSABLE_STREAK_LIMIT_DEFAULT,
        ),
    )
    safe_scan_soft_timeout_ms = max(
        0,
        _int_env(
            "IBKR_PROGRESSIVE_SAFE_SCAN_SOFT_TIMEOUT_MS",
            PROGRESSIVE_SAFE_SCAN_SOFT_TIMEOUT_MS_DEFAULT,
        ),
    )
    _log_ibkr_two_phase_config(two_phase_enabled, two_phase_put_window)
    _log_ibkr_quick_gate_config(quick_premium_gate_enabled)
    _log_ibkr_progressive_safe_scan_config(
        progressive_safe_scan_enabled,
        max_valid_puts_to_probe,
        safe_scan_unusable_streak_limit,
        safe_scan_soft_timeout_ms,
    )
    option_generic_ticks = _str_env("IBKR_OPTION_GENERIC_TICKS", "100,101,106,221")
    requested_expiration = os.environ.get("IBKR_OPTION_EXPIRATION")
    requested_expiration = (
        str(requested_expiration).strip() if requested_expiration is not None else ""
    )
    debug = _parse_bool(os.environ.get("DEBUG_IBKR"), False)

    base = {
        "ok": False,
        "mode": "ibkr_readonly_shadow",
        "provider": "IBKR",
        "bridge": "ib_async",
        "readOnly": True,
        "canTrade": False,
        "startupFetchDisabled": True,
        "connected": False,
        "symbol": symbol,
        "method": "wheel_safe_aggressive_ibkr_shadow",
    }

    if not read_only:
        _emit({**base, "error": "IBKR_READ_ONLY doit être true pour ce test (sécurité)."})
        return 1

    ib = IB()
    requested_contracts: list = []
    rejected: list[dict] = []
    em_options_out: list[dict] = []
    warnings: list[str] = []
    ibkr_call_metrics = {
        "stockQualifyCalls": 0,
        "optionQualifyCalls": 0,
        "optionChainRequests": 0,
        "stockMarketDataRequests": 0,
        "optionMarketDataRequests": 0,
        "expectedMoveOptionRequests": 0,
        "putCandidateOptionRequests": 0,
        "expectedMoveContractsRequested": 0,
        "putCandidateContractsRequested": 0,
        "cancelMarketDataCalls": 0,
        "marketDataWaits": 0,
        "timeouts": 0,
        "rawStrikesChecked": 0,
        "validCallStrikesCount": 0,
        "validPutStrikesCount": 0,
        "durationMs": 0,
        "approxIbkrCalls": 0,
        "totalApproxCalls": 0,
        "quickGateEvaluated": 0,
        "quickGateSkipped": 0,
        "quickGateFallback": 0,
        "quickGatePassed": 0,
        "quickGateRejected": 0,
        "quickGateSavedApproxCalls": 0,
        "putCandidateContractsActuallyRequested": 0,
        "putQuotesAvoidedByQuickGate": 0,
        # LOTB-EVIDENCE-BEGIN
        "marketDataSubscriptionsIssued": 0,
        "marketDataSubscriptionsReused": 0,
        "marketDataSubscriptionsKeptPending": 0,
        # LOTB-EVIDENCE-END
        # --- Descente progressive SAFE (voir IBKR_PROGRESSIVE_SAFE_SCAN) ---
        "progressiveSafeScanEnabled": False,
        "validPutContractsChecked": 0,
        "invalidPutStrikesSkipped": 0,
        "rawPutStrikesExamined": 0,
        "safeScanStoppedReason": None,
        "safeScanStoppedAtStrike": None,
        "safeScanTargetPremium": None,
        "safeScanLastAboveTargetStrike": None,
        "maxValidPutContractsToProbe": 0,
        # --- Garde-fous anti-illiquidité (soft timeout + streak inexploitable) ---
        "unusableQuoteStreak": 0,
        "unusableQuoteCount": 0,
        "softTimeoutTriggered": False,
        "lastSafeScanStage": None,
        "timeoutStage": None,
        "unusablePutContractsQuoted": 0,
        "putContractsQuotedTotal": 0,
    }
    forensic_state = _new_forensic_state(started_at)
    forensic_state["ib"] = ib
    forensic_state["ibkrCallMetrics"] = ibkr_call_metrics
    _FORENSIC_ATTACH_STATE = forensic_state

    def _safe_int(value):
        try:
            return int(value)
        except Exception:
            return 0

    def _metric_add(key: str, amount: int = 1):
        ibkr_call_metrics[key] = _safe_int(ibkr_call_metrics.get(key, 0)) + int(amount)

    def _qualify_stock(contract):
        _metric_add("stockQualifyCalls")
        return ib.qualifyContracts(contract)

    def _qualify_option(contract):
        _metric_add("optionQualifyCalls")
        return ib.qualifyContracts(contract)

    def _req_mkt_data(contract, option_kind=None):
        # LOTB-EVIDENCE-BEGIN
        validator = has_valid_underlying_quote if option_kind == "stock" else has_valid_option_quote
        existing, disposition = _lotb_prepare_subscription(ib, contract, validator)
        if existing is not None:
            if disposition == "reused":
                _metric_add("marketDataSubscriptionsReused")
            else:
                _metric_add("marketDataSubscriptionsKeptPending")
            return existing
        _metric_add("marketDataSubscriptionsIssued")
        # LOTB-EVIDENCE-END
        if option_kind == "expected_move":
            _metric_add("expectedMoveOptionRequests")
            _metric_add("optionMarketDataRequests")
        elif option_kind == "put_candidate":
            _metric_add("putCandidateOptionRequests")
            _metric_add("optionMarketDataRequests")
        elif option_kind == "stock":
            _metric_add("stockMarketDataRequests")
        else:
            _metric_add("optionMarketDataRequests")
        generic_ticks = "" if option_kind == "stock" else option_generic_ticks
        ticker = ib.reqMktData(contract, generic_ticks, False, False)
        _forensic_record_request(forensic_state, contract, ticker, option_kind)
        return ticker

    def _cancel_mkt_data(contract):
        _metric_add("cancelMarketDataCalls")
        return ib.cancelMktData(contract)

    def _sleep(seconds: float):
        _metric_add("marketDataWaits")
        return ib.sleep(seconds)

    def _req_option_chain(symbol_in, exchange_in, sec_type, con_id):
        _metric_add("optionChainRequests")
        return ib.reqSecDefOptParams(symbol_in, exchange_in, sec_type, con_id)

    try:
        try:
            ib.connect(
                host=host,
                port=port,
                clientId=client_id,
                timeout=6,
                readonly=True,
                fetchFields=StartupFetchNONE,
            )
        except Exception as e:
            _emit(
                _apply_dev_overlay(
                    {
                        **base,
                        "error": f"connect_failed_startup_fetch_none_required: {type(e).__name__}: {e}",
                    },
                    incomplete_md=True,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1

        if not ib.isConnected():
            _emit(
                _apply_dev_overlay(
                    {**base, "error": "Connexion refusée ou synchronisation incomplète"},
                    incomplete_md=True,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1

        if hasattr(ib, "reqMarketDataType"):
            ib.reqMarketDataType(market_data_type)
        # LOTB-EVIDENCE-BEGIN
        _lotb_begin_quote_window(
            ib,
            forensic_state,
            market_data_type if hasattr(ib, "reqMarketDataType") else None,
        )
        # LOTB-EVIDENCE-END
        try:
            if hasattr(ib, "errorEvent"):
                ib.errorEvent += _make_ibkr_error_recorder(forensic_state)
        except Exception:
            pass

        underlying = Stock(symbol, exchange, currency)
        qu = _qualify_stock(underlying)
        if not (isinstance(qu, list) and qu and qu[0]):
            _emit(
                _apply_dev_overlay(
                    {**base, "connected": True, "error": "underlying_contract_not_qualified"},
                    incomplete_md=False,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1
        underlying = qu[0]
        con_id = _safe_attr(underlying, "conId")
        if not (isinstance(con_id, int) and con_id > 0):
            _emit(
                _apply_dev_overlay(
                    {**base, "connected": True, "error": "underlying_conid_missing"},
                    incomplete_md=False,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1

        u_tk = _req_mkt_data(underlying, option_kind="stock")
        requested_contracts.append(underlying)
        wait_for_quotes(ib, [u_tk], has_valid_underlying_quote, timeout_s=2.0, poll_ms=100)

        u_b = _finite_number(_safe_attr(u_tk, "bid"))
        u_a = _finite_number(_safe_attr(u_tk, "ask"))
        u_l = _finite_number(_safe_attr(u_tk, "last"))
        u_c = _finite_number(_safe_attr(u_tk, "close"))
        u_mp = _extract_market_price(u_tk)
        underlying_price = _pick_underlying_price(u_b, u_a, u_l, u_c, u_mp)
        # LOTB-EVIDENCE-BEGIN
        lotb_underlying_price_source = _lotb_underlying_price_source(u_b, u_a, u_l, u_c, u_mp)
        lotb_underlying_price_input = _lotb_underlying_price_input(
            u_tk, lotb_underlying_price_source, u_b, u_a, u_l, u_mp,
        )
        lotb_underlying_quote_evidence = _lotb_quote_evidence(u_tk, underlying)
        # LOTB-EVIDENCE-END
        if underlying_price is None:
            _emit(
                _apply_dev_overlay(
                    {
                        **base,
                        "connected": True,
                        "error": "underlying_price_unavailable",
                        "underlyingTickerHint": {"bid": u_b, "ask": u_a, "last": u_l, "close": u_c},
                    },
                    incomplete_md=True,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1

        chains = _req_option_chain(symbol, option_params_exchange, "STK", int(con_id))
        chains = list(chains or [])
        if not chains:
            _emit(
                _apply_dev_overlay(
                    {
                        **base,
                        "connected": True,
                        "underlyingPrice": underlying_price,
                        "error": "option_params_not_found",
                    },
                    incomplete_md=False,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1
        ch = _pick_chain(chains, symbol)
        if ch is None:
            _emit(
                _apply_dev_overlay(
                    {
                        **base,
                        "connected": True,
                        "underlyingPrice": underlying_price,
                        "error": "option_chain_selection_failed",
                    },
                    incomplete_md=False,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1

        trading_class = str(_safe_attr(ch, "tradingClass") or symbol).strip().upper()
        expirations = _normalize_expirations(_safe_attr(ch, "expirations"))
        strikes = _normalize_strikes(_safe_attr(ch, "strikes"))
        expiration, _ = _pick_expiration(expirations, requested_expiration)
        if not expiration or not strikes:
            _emit(
                _apply_dev_overlay(
                    {
                        **base,
                        "connected": True,
                        "underlyingPrice": underlying_price,
                        "expiration": expiration,
                        "error": "no_expiration_or_strikes",
                    },
                    incomplete_md=False,
                    dev_display=True,
                    sym_hint=symbol,
                )
            )
            return 1

        def _one_option(st: float, rght: str):
            opt = Option(
                symbol=symbol,
                lastTradeDateOrContractMonth=expiration,
                strike=float(st),
                right=rght,
                exchange="SMART",
                currency=currency,
                multiplier="100",
                tradingClass=trading_class,
            )
            qo = _qualify_option(opt)
            return qo[0] if (isinstance(qo, list) and qo and qo[0]) else None

        original_nearest_raw_index = _nearest_atm_index(strikes, float(underlying_price))
        original_nearest_raw_strike = strikes[original_nearest_raw_index]
        validation_strikes: list[float] = []
        valid_call_contracts: dict[float, object] = {}
        valid_put_contracts: dict[float, object] = {}
        valid_call_strikes: list[float] = []
        valid_put_strikes: list[float] = []
        valid_straddle_strikes: list[float] = []
        strike_validation: dict = {}
        chosen_put_strikes: list[float] = []
        aggressive_reference_strike: float | None = None
        quick_gate_fast_reject = False
        safe_scan_stopped_reason: str | None = None

        s_atm_c = s_atm_p = None
        c_atm_c = c_atm_p = None
        _a1: list[float] = []
        _a2: list[float] = []
        n1 = n2 = 0
        s_call_p1 = s_call_p2 = None
        s_put_m1 = s_put_m2 = None
        c_s1c = c_s2c = c_s1p = c_s2p = None
        a_s1c: list[float] = []
        a_s2c: list[float] = []
        a_s1p: list[float] = []
        a_s2p: list[float] = []
        n_s1c = n_s2c = n_s1p = n_s2p = 0
        atm_strike = None

        if not two_phase_enabled:
            validation_limit = min(40, len(strikes))
            half_window = validation_limit // 2
            start = max(0, original_nearest_raw_index - half_window)
            end = min(len(strikes), start + validation_limit)
            start = max(0, end - validation_limit)
            validation_strikes = strikes[start:end]

            for st in validation_strikes:
                call_contract = _one_option(st, "C")
                if call_contract is not None:
                    valid_call_contracts[st] = call_contract
                else:
                    rejected.append(
                        {
                            "role": "strike_validation_call",
                            "right": "C",
                            "strike": st,
                            "reason": "option_contract_not_qualified",
                        }
                    )
                put_contract = _one_option(st, "P")
                if put_contract is not None:
                    valid_put_contracts[st] = put_contract
                else:
                    rejected.append(
                        {
                            "role": "strike_validation_put",
                            "right": "P",
                            "strike": st,
                            "reason": "option_contract_not_qualified",
                        }
                    )

            valid_call_strikes = sorted(valid_call_contracts)
            valid_put_strikes = sorted(valid_put_contracts)
            valid_straddle_strikes = sorted(
                set(valid_call_strikes).intersection(valid_put_strikes)
            )
            strike_validation = {
                "rawStrikesChecked": len(validation_strikes),
                "validCallStrikesCount": len(valid_call_strikes),
                "validPutStrikesCount": len(valid_put_strikes),
                "validStraddleStrikesCount": len(valid_straddle_strikes),
                "validStraddleStrikesSample": valid_straddle_strikes[:10],
            }
            ibkr_call_metrics["rawStrikesChecked"] = len(validation_strikes)
            ibkr_call_metrics["validCallStrikesCount"] = len(valid_call_strikes)
            ibkr_call_metrics["validPutStrikesCount"] = len(valid_put_strikes)

            if not valid_straddle_strikes:
                _emit(
                    _apply_dev_overlay(
                        {
                            **base,
                            "connected": True,
                            "expiration": expiration,
                            "underlyingPrice": underlying_price,
                            "targetPremiumRaw": float(underlying_price) * MIN_PREMIUM_YIELD,
                            "targetPremium": _round_money_half_up(
                                float(underlying_price) * MIN_PREMIUM_YIELD
                            ),
                            "error": "atm_straddle_unavailable",
                            "errorDetail": "atm_straddle_contracts_absent",
                            "failureStage": "atm_contract_missing",
                            "strikeValidation": strike_validation,
                            "rejected": rejected,
                            "putCandidates": [],
                        },
                        incomplete_md=True,
                        dev_display=True,
                        sym_hint=symbol,
                        log_suffix="atm_straddle_unavailable",
                    )
                )
                return 1

            atm_strike = min(
                valid_straddle_strikes, key=lambda st: abs(st - float(underlying_price))
            )

            s_atm_c = s_atm_p = atm_strike
            c_atm_c = valid_call_contracts.get(atm_strike)
            c_atm_p = valid_put_contracts.get(atm_strike)
            _a1 = _a2 = [atm_strike]
            n1 = n2 = 1

            calls_above = [st for st in valid_call_strikes if st > atm_strike]
            puts_below = sorted(
                [st for st in valid_put_strikes if st < atm_strike], reverse=True
            )

            s_call_p1 = calls_above[0] if len(calls_above) >= 1 else None
            s_call_p2 = calls_above[1] if len(calls_above) >= 2 else None
            s_put_m1 = puts_below[0] if len(puts_below) >= 1 else None
            s_put_m2 = puts_below[1] if len(puts_below) >= 2 else None

            c_s1c = valid_call_contracts.get(s_call_p1) if s_call_p1 is not None else None
            c_s2c = valid_call_contracts.get(s_call_p2) if s_call_p2 is not None else None
            c_s1p = valid_put_contracts.get(s_put_m1) if s_put_m1 is not None else None
            c_s2p = valid_put_contracts.get(s_put_m2) if s_put_m2 is not None else None

            a_s1c = [s_call_p1] if s_call_p1 is not None else []
            a_s2c = [s_call_p2] if s_call_p2 is not None else []
            a_s1p = [s_put_m1] if s_put_m1 is not None else []
            a_s2p = [s_put_m2] if s_put_m2 is not None else []
            n_s1c = 1 if s_call_p1 is not None else 0
            n_s2c = 1 if s_call_p2 is not None else 0
            n_s1p = 1 if s_put_m1 is not None else 0
            n_s2p = 1 if s_put_m2 is not None else 0

            puts_below_or_at = [s for s in valid_put_strikes if s <= float(underlying_price)]
            puts_below_or_at.sort(reverse=True)
            chosen_put_strikes = puts_below_or_at[:max_strikes]
        else:
            atm_index = _nearest_atm_index(strikes, float(underlying_price))
            s_atm_c, c_atm_c, _a1, n1 = _find_leg_with_fallback(
                strikes, atm_index, "C", _one_option
            )
            s_atm_p, c_atm_p, _a2, n2 = _find_leg_with_fallback(
                strikes, atm_index, "P", _one_option
            )
            if c_atm_c is not None:
                valid_call_contracts[float(s_atm_c)] = c_atm_c
            if c_atm_p is not None:
                valid_put_contracts[float(s_atm_p)] = c_atm_p
            if c_atm_c is None or c_atm_p is None:
                strike_validation = {
                    "rawStrikesChecked": len(strikes),
                    "validCallStrikesCount": len(valid_call_contracts),
                    "validPutStrikesCount": len(valid_put_contracts),
                    "validStraddleStrikesCount": 0,
                    "validStraddleStrikesSample": [],
                }
                ibkr_call_metrics["rawStrikesChecked"] = len(strikes)
                ibkr_call_metrics["validCallStrikesCount"] = len(valid_call_contracts)
                ibkr_call_metrics["validPutStrikesCount"] = len(valid_put_contracts)
                _emit(
                    _apply_dev_overlay(
                        {
                            **base,
                            "connected": True,
                            "expiration": expiration,
                            "underlyingPrice": underlying_price,
                            "targetPremiumRaw": float(underlying_price) * MIN_PREMIUM_YIELD,
                            "targetPremium": _round_money_half_up(
                                float(underlying_price) * MIN_PREMIUM_YIELD
                            ),
                            "error": "atm_straddle_unavailable",
                            "errorDetail": "atm_straddle_qualification_failed",
                            "failureStage": "atm_qualification_failed",
                            "strikeValidation": strike_validation,
                            "rejected": rejected,
                            "putCandidates": [],
                        },
                        incomplete_md=True,
                        dev_display=True,
                        sym_hint=symbol,
                        log_suffix="atm_straddle_unavailable_two_phase",
                    )
                )
                return 1

            atm_strike = float(s_atm_c)
            s_call_p1, c_s1c, a_s1c, n_s1c = _find_leg_with_fallback(
                strikes, _bounded_index(atm_index + 1, 0, len(strikes) - 1), "C", _one_option
            )
            s_put_m1, c_s1p, a_s1p, n_s1p = _find_leg_with_fallback(
                strikes, _bounded_index(atm_index - 1, 0, len(strikes) - 1), "P", _one_option
            )
            s_call_p2, c_s2c, a_s2c, n_s2c = _find_leg_with_fallback(
                strikes, _bounded_index(atm_index + 2, 0, len(strikes) - 1), "C", _one_option
            )
            s_put_m2, c_s2p, a_s2p, n_s2p = _find_leg_with_fallback(
                strikes, _bounded_index(atm_index - 2, 0, len(strikes) - 1), "P", _one_option
            )

            for st, qc in (
                (s_call_p1, c_s1c),
                (s_call_p2, c_s2c),
            ):
                if st is not None and qc is not None:
                    valid_call_contracts[float(st)] = qc
            for st, qc in (
                (s_put_m1, c_s1p),
                (s_put_m2, c_s2p),
            ):
                if st is not None and qc is not None:
                    valid_put_contracts[float(st)] = qc

            valid_call_strikes = sorted(valid_call_contracts)
            valid_put_strikes = sorted(valid_put_contracts)
            valid_straddle_strikes = sorted(
                set(valid_call_strikes).intersection(valid_put_strikes)
            )
            strike_validation = {
                "rawStrikesChecked": len(strikes),
                "validCallStrikesCount": len(valid_call_strikes),
                "validPutStrikesCount": len(valid_put_strikes),
                "validStraddleStrikesCount": len(valid_straddle_strikes),
                "validStraddleStrikesSample": valid_straddle_strikes[:10],
                "twoPhaseAtmAttemptedCallStrikes": _a1,
                "twoPhaseAtmAttemptedPutStrikes": _a2,
                "twoPhaseMode": True,
            }
            ibkr_call_metrics["rawStrikesChecked"] = len(strikes)
            ibkr_call_metrics["validCallStrikesCount"] = len(valid_call_strikes)
            ibkr_call_metrics["validPutStrikesCount"] = len(valid_put_strikes)

        leg_tickers: dict[tuple[str, str, float], object] = {}
        leg_meta: dict[tuple[str, str, float], dict] = {}

        def _register_leg(role: str, rght: str, k: float | None, c, att: list, n: int) -> None:
            if c is None or k is None:
                return
            tk = _req_mkt_data(c, option_kind="expected_move")
            requested_contracts.append(c)
            key = (role, rght, float(k))
            leg_tickers[key] = tk
            leg_meta[key] = {
                "attemptedStrikes": list(att),
                "selectedAfterAttempts": n,
            }

        if c_atm_c is not None and s_atm_c is not None and n1:
            _register_leg("atm_call", "C", s_atm_c, c_atm_c, _a1, n1)
        if c_atm_p is not None and s_atm_p is not None and n2:
            _register_leg("atm_put", "P", s_atm_p, c_atm_p, _a2, n2)
        if c_s1c is not None and s_call_p1 is not None and n_s1c:
            _register_leg("strangle1_call", "C", s_call_p1, c_s1c, a_s1c, n_s1c)
        if c_s1p is not None and s_put_m1 is not None and n_s1p:
            _register_leg("strangle1_put", "P", s_put_m1, c_s1p, a_s1p, n_s1p)
        if c_s2c is not None and s_call_p2 is not None and n_s2c:
            _register_leg("strangle2_call", "C", s_call_p2, c_s2c, a_s2c, n_s2c)
        if c_s2p is not None and s_put_m2 is not None and n_s2p:
            _register_leg("strangle2_put", "P", s_put_m2, c_s2p, a_s2p, n_s2p)
        ibkr_call_metrics["expectedMoveContractsRequested"] = len(leg_tickers)

        put_tickers: list[tuple[float, object]] = []
        if not two_phase_enabled:
            ibkr_call_metrics["putCandidateContractsRequested"] = len(chosen_put_strikes)
            for strike in chosen_put_strikes:
                qc = valid_put_contracts.get(strike)
                if qc is None:
                    qc = _one_option(strike, "P")
                if qc is None:
                    rejected.append(
                        {
                            "role": "wheel_put",
                            "right": right,
                            "strike": strike,
                            "reason": "option_contract_not_qualified",
                        }
                    )
                    continue
                valid_put_contracts[strike] = qc
                tk = _req_mkt_data(qc, option_kind="put_candidate")
                requested_contracts.append(qc)
                put_tickers.append((strike, tk))

        wait_for_quotes(
            ib,
            [tk for tk in list(leg_tickers.values()) + [pt[1] for pt in put_tickers]],
            has_valid_option_quote,
            timeout_s=5.0,
            poll_ms=100,
        )

        # ---------- expected move : extraction quotes ----------
        def _leg_row(role: str, rght: str, k: float):
            t = leg_tickers.get((role, rght, float(k)))
            if t is None:
                return None
            q = _leg_quotes(t)
            m = leg_meta.get((role, rght, float(k)), {})
            em_options_out.append(
                {
                    "role": role,
                    "right": rght,
                    "strike": k,
                    "attemptedStrikes": m.get("attemptedStrikes", []),
                    "selectedAfterAttempts": m.get("selectedAfterAttempts", 0),
                    **q,
                }
            )
            return q["primeUsed"]

        def _pleg(role: str, rght: str, k: float | None) -> float | None:
            if k is None:
                return None
            return _leg_row(role, rght, k)

        p_atm_c = _pleg("atm_call", "C", s_atm_c) if c_atm_c else None
        p_atm_pu = _pleg("atm_put", "P", s_atm_p) if c_atm_p else None
        p_s1_c = _pleg("strangle1_call", "C", s_call_p1)
        p_s1_p = _pleg("strangle1_put", "P", s_put_m1)
        p_s2_c = _pleg("strangle2_call", "C", s_call_p2)
        p_s2_p = _pleg("strangle2_put", "P", s_put_m2)

        if p_atm_c is None or p_atm_pu is None:
            _emit(
                _apply_dev_overlay(
                    {
                        **base,
                        "connected": True,
                        "expiration": expiration,
                        "underlyingPrice": underlying_price,
                        "targetPremiumRaw": float(underlying_price) * MIN_PREMIUM_YIELD,
                        "targetPremium": _round_money_half_up(
                            float(underlying_price) * MIN_PREMIUM_YIELD
                        ),
                        "error": "atm_straddle_unavailable",
                        "errorDetail": "atm_straddle_quotes_missing",
                        "failureStage": "atm_quotes_missing",
                        "strikeValidation": strike_validation,
                        "rejected": rejected,
                        "expectedMoveOptions": em_options_out,
                        "putCandidates": [],
                    },
                    incomplete_md=True,
                    dev_display=True,
                    sym_hint=symbol,
                    log_suffix="atm_straddle_quotes_missing",
                )
            )
            return 1

        atm_straddle_val = p_atm_c + p_atm_pu
        s1_val = (p_s1_c + p_s1_p) if p_s1_c is not None and p_s1_p is not None else None
        s2_val = (p_s2_c + p_s2_p) if p_s2_c is not None and p_s2_p is not None else None

        parts: list[tuple[float, float]] = [(W_ATM, atm_straddle_val)]
        if s1_val is not None:
            parts.append((W_S1, s1_val))
        if s2_val is not None:
            parts.append((W_S2, s2_val))
        w_sum = sum(p[0] for p in parts)
        if w_sum <= 0:
            _emit(
                _apply_dev_overlay(
                    {
                        **base,
                        "connected": True,
                        "expiration": expiration,
                        "underlyingPrice": underlying_price,
                        "targetPremiumRaw": float(underlying_price) * MIN_PREMIUM_YIELD,
                        "targetPremium": _round_money_half_up(
                            float(underlying_price) * MIN_PREMIUM_YIELD
                        ),
                        "error": "expected_move_unavailable",
                        "expectedMoveOptions": em_options_out,
                        "putCandidates": [],
                    },
                    incomplete_md=True,
                    dev_display=True,
                    sym_hint=symbol,
                    log_suffix="expected_move_unavailable",
                )
            )
            return 1
        expected_move = sum(p[0] * p[1] for p in parts) / w_sum
        # LOTB-EVIDENCE-BEGIN
        lotb_used_em_roles = {"atm_call", "atm_put"}
        if s1_val is not None:
            lotb_used_em_roles.update(("strangle1_call", "strangle1_put"))
        if s2_val is not None:
            lotb_used_em_roles.update(("strangle2_call", "strangle2_put"))
        for leg in em_options_out:
            leg["usedInExpectedMove"] = leg["role"] in lotb_used_em_roles
        # LOTB-EVIDENCE-END
        lower_bound = float(underlying_price) - expected_move
        upper_bound = float(underlying_price) + expected_move
        target_premium_raw = float(underlying_price) * MIN_PREMIUM_YIELD
        target_premium = _round_money_half_up(target_premium_raw)

        if two_phase_enabled:

            def _put_ticker_has_strike(st: float) -> bool:
                return any(abs(float(s) - float(st)) < 1e-9 for s, _ in put_tickers)

            def _add_put_candidate_ticker(strike: float) -> bool:
                if _put_ticker_has_strike(strike):
                    return True
                qc = valid_put_contracts.get(strike)
                if qc is None:
                    qc = _one_option(strike, "P")
                if qc is None:
                    rejected.append(
                        {
                            "role": "wheel_put",
                            "right": right,
                            "strike": strike,
                            "reason": "option_contract_not_qualified",
                        }
                    )
                    return False
                valid_put_contracts[strike] = qc
                tk = _req_mkt_data(qc, option_kind="put_candidate")
                requested_contracts.append(qc)
                put_tickers.append((strike, tk))
                return True

            puts_below_lower = sorted([s for s in strikes if s < lower_bound], reverse=True)

            if progressive_safe_scan_enabled:
                # =====================================================
                # DESCENTE PROGRESSIVE SUR CONTRATS PUT QUALIFIÉS
                # Remplace la fenêtre brute de N strikes bruts par une
                # descente contrat par contrat : les strikes bruts sans
                # contrat coté pour l'expiration sont ignorés (aucun
                # reqMktData), seuls les vrais contrats PUT qualifiés sont
                # cotés, et on arrête dès qu'un vrai contrat passe sous
                # targetPremium. Un garde-fou borne le nombre de VRAIS
                # contrats sondés (max_valid_puts_to_probe).
                # =====================================================
                raw_put_strikes_examined = 0
                valid_put_contracts_checked = 0
                invalid_put_strikes_skipped = 0
                safe_scan_stopped_at_strike: float | None = None
                safe_scan_last_above_target_strike: float | None = None
                # Garde-fous anti-illiquidité (voir constantes en tête de module).
                unusable_quote_streak = 0
                unusable_quote_count = 0
                unusable_put_contracts_quoted = 0
                put_contracts_quoted_total = 0
                soft_timeout_triggered = False
                last_safe_scan_stage: str | None = None
                safe_scan_soft_timeout_s = safe_scan_soft_timeout_ms / 1000.0

                for raw_strike in puts_below_lower:
                    # Soft timeout interne par ticker : on s'arrête AVANT le hard
                    # timeout batch (~30 s, mesuré depuis le spawn du sous-process).
                    # started_at ~= début du sous-process, donc 24 s laissent une
                    # marge pour émettre un résultat propre. Si un candidat SAFE
                    # >= targetPremium a déjà été trouvé, la sélection aval le
                    # conserve ; sinon on rejette proprement (soft timeout).
                    if (
                        safe_scan_soft_timeout_ms > 0
                        and (time.monotonic() - started_at) >= safe_scan_soft_timeout_s
                    ):
                        soft_timeout_triggered = True
                        last_safe_scan_stage = "soft_timeout_guard"
                        if safe_scan_last_above_target_strike is not None:
                            safe_scan_stopped_reason = "soft_timeout_guard_with_candidate"
                        else:
                            safe_scan_stopped_reason = "ibkr_soft_timeout"
                            ibkr_call_metrics["timeoutStage"] = (
                                "safe_scan_soft_timeout_internal"
                            )
                        break

                    if valid_put_contracts_checked >= max_valid_puts_to_probe:
                        safe_scan_stopped_reason = "max_valid_puts_guard"
                        break
                    raw_put_strikes_examined += 1

                    qc = valid_put_contracts.get(raw_strike)
                    if qc is None:
                        qc = _one_option(raw_strike, "P")
                    if qc is None:
                        # Strike brut sans contrat coté pour cette expiration :
                        # on saute, sans reqMktData.
                        invalid_put_strikes_skipped += 1
                        rejected.append(
                            {
                                "role": "wheel_put",
                                "right": right,
                                "strike": raw_strike,
                                "reason": "option_contract_not_qualified",
                            }
                        )
                        continue

                    # Vrai contrat PUT qualifié : on le cote.
                    valid_put_contracts[raw_strike] = qc
                    tk = _req_mkt_data(qc, option_kind="put_candidate")
                    requested_contracts.append(qc)
                    put_tickers.append((raw_strike, tk))
                    chosen_put_strikes.append(raw_strike)
                    put_contracts_quoted_total += 1

                    wait_for_quotes(
                        ib,
                        [tk],
                        has_valid_option_quote,
                        timeout_s=2.0,
                        poll_ms=100,
                    )
                    probe_bid = _finite_number(_safe_attr(tk, "bid"))
                    probe_ask = _finite_number(_safe_attr(tk, "ask"))

                    # Quote inexploitable : bid absent / None / non numérique / <= 0,
                    # ou bid/ask incohérent (ask < bid). Un bid 0 suit la même règle
                    # qu'un bid absent : ce n'est PAS un arrêt financier under-target.
                    # L'absence d'ask seule, quand le bid est valide, n'est PAS
                    # comptée inexploitable. N quotes inexploitables CONSÉCUTIVES
                    # stoppent la descente. Une cotation vraiment exploitable remet
                    # le compteur à zéro. Les inutilisables n'entrent pas dans les
                    # 12 PUT valides.
                    quote_unusable = (
                        probe_bid is None
                        or probe_bid <= 0
                        or (probe_ask is not None and probe_ask < probe_bid)
                    )
                    if quote_unusable:
                        unusable_quote_count += 1
                        unusable_quote_streak += 1
                        unusable_put_contracts_quoted += 1
                        if unusable_quote_streak >= safe_scan_unusable_streak_limit:
                            last_safe_scan_stage = "unusable_quote_streak_abort"
                            safe_scan_stopped_at_strike = raw_strike
                            if safe_scan_last_above_target_strike is not None:
                                safe_scan_stopped_reason = "illiquid_options_chain"
                            else:
                                safe_scan_stopped_reason = "no_bid_ask_fast_abort"
                            break
                        continue

                    unusable_quote_streak = 0
                    valid_put_contracts_checked += 1

                    if aggressive_reference_strike is None:
                        aggressive_reference_strike = raw_strike
                        if probe_bid is not None and probe_bid < target_premium:
                            safe_scan_stopped_reason = "aggressive_below_target_premium"
                            safe_scan_stopped_at_strike = raw_strike
                            break
                        continue

                    if probe_bid >= target_premium:
                        safe_scan_last_above_target_strike = raw_strike
                        continue
                    safe_scan_stopped_reason = "below_target_premium"
                    safe_scan_stopped_at_strike = raw_strike
                    break

                if safe_scan_stopped_reason is None:
                    safe_scan_stopped_reason = "raw_strikes_exhausted"
                if last_safe_scan_stage is None:
                    last_safe_scan_stage = safe_scan_stopped_reason

                ibkr_call_metrics["putCandidateContractsRequested"] = len(chosen_put_strikes)
                ibkr_call_metrics["progressiveSafeScanEnabled"] = True
                ibkr_call_metrics["validPutContractsChecked"] = valid_put_contracts_checked
                ibkr_call_metrics["invalidPutStrikesSkipped"] = invalid_put_strikes_skipped
                ibkr_call_metrics["rawPutStrikesExamined"] = raw_put_strikes_examined
                ibkr_call_metrics["safeScanStoppedReason"] = safe_scan_stopped_reason
                ibkr_call_metrics["safeScanStoppedAtStrike"] = safe_scan_stopped_at_strike
                ibkr_call_metrics["safeScanTargetPremium"] = target_premium
                ibkr_call_metrics["safeScanLastAboveTargetStrike"] = (
                    safe_scan_last_above_target_strike
                )
                ibkr_call_metrics["maxValidPutContractsToProbe"] = max_valid_puts_to_probe
                ibkr_call_metrics["unusableQuoteStreak"] = unusable_quote_streak
                ibkr_call_metrics["unusableQuoteCount"] = unusable_quote_count
                ibkr_call_metrics["unusablePutContractsQuoted"] = unusable_put_contracts_quoted
                ibkr_call_metrics["putContractsQuotedTotal"] = put_contracts_quoted_total
                ibkr_call_metrics["softTimeoutTriggered"] = soft_timeout_triggered
                ibkr_call_metrics["lastSafeScanStage"] = last_safe_scan_stage
            else:
                if puts_below_lower:
                    aggressive_reference_strike = puts_below_lower[0]
                    aggr_index = strikes.index(aggressive_reference_strike)
                    start_index = max(0, aggr_index - (two_phase_put_window - 1))
                    window_slice = strikes[start_index:aggr_index + 1]
                    chosen_put_strikes = sorted(
                        [s for s in window_slice if s <= aggressive_reference_strike],
                        reverse=True,
                    )
                else:
                    chosen_put_strikes = []

                ibkr_call_metrics["putCandidateContractsRequested"] = len(chosen_put_strikes)

                if not quick_premium_gate_enabled:
                    _metric_add("quickGateSkipped")
                    for strike in chosen_put_strikes:
                        _add_put_candidate_ticker(strike)
                elif chosen_put_strikes:
                    _metric_add("quickGateEvaluated")
                    aggressive_strike = float(chosen_put_strikes[0])
                    aggr_qc = valid_put_contracts.get(aggressive_strike)
                    if aggr_qc is None:
                        aggr_qc = _one_option(aggressive_strike, "P")

                    if aggr_qc is None:
                        _metric_add("quickGateFallback")
                        _log_ibkr_quick_gate(
                            symbol,
                            lower_bound,
                            aggressive_strike,
                            None,
                            target_premium,
                            "fallback",
                        )
                        for strike in chosen_put_strikes:
                            _add_put_candidate_ticker(strike)
                    else:
                        valid_put_contracts[aggressive_strike] = aggr_qc
                        aggr_tk = _req_mkt_data(aggr_qc, option_kind="put_candidate")
                        requested_contracts.append(aggr_qc)
                        put_tickers.append((aggressive_strike, aggr_tk))
                        wait_for_quotes(
                            ib,
                            [aggr_tk],
                            has_valid_option_quote,
                            timeout_s=2.0,
                            poll_ms=100,
                        )
                        gate_bid = _finite_number(_safe_attr(aggr_tk, "bid"))
                        gate_ask = _finite_number(_safe_attr(aggr_tk, "ask"))
                        gate_quote_ok = bool(
                            has_valid_option_quote(aggr_tk)
                            and gate_bid is not None
                            and gate_ask is not None
                        )

                        if not gate_quote_ok:
                            _metric_add("quickGateFallback")
                            _log_ibkr_quick_gate(
                                symbol,
                                lower_bound,
                                aggressive_strike,
                                gate_bid,
                                target_premium,
                                "fallback",
                            )
                            for strike in chosen_put_strikes:
                                _add_put_candidate_ticker(strike)
                        elif gate_bid >= target_premium:
                            _metric_add("quickGatePassed")
                            _log_ibkr_quick_gate(
                                symbol,
                                lower_bound,
                                aggressive_strike,
                                gate_bid,
                                target_premium,
                                "full_scan",
                            )
                            for strike in chosen_put_strikes[1:]:
                                _add_put_candidate_ticker(strike)
                        else:
                            saved = max(0, len(chosen_put_strikes) - 1)
                            _metric_add("quickGateRejected")
                            _metric_add("quickGateSavedApproxCalls", saved)
                            _metric_add("putQuotesAvoidedByQuickGate", saved)
                            quick_gate_fast_reject = True
                            _log_ibkr_quick_gate(
                                symbol,
                                lower_bound,
                                aggressive_strike,
                                gate_bid,
                                target_premium,
                                "skip_full_scan",
                            )

            if put_tickers:
                wait_for_quotes(
                    ib,
                    [pt[1] for pt in put_tickers],
                    has_valid_option_quote,
                    timeout_s=2.0,
                    poll_ms=100,
                )

        em_components = {
            "atmStraddle": {
                "available": True,
                "weight": W_ATM,
                "strike": atm_strike,
                "originalNearestRawStrike": original_nearest_raw_strike,
                "selectedValidAtmStrike": atm_strike,
                "selectedFromValidatedStrikes": True,
                "callPrime": p_atm_c,
                "putPrime": p_atm_pu,
                "value": atm_straddle_val,
            },
            "strangle1": {
                "available": s1_val is not None,
                "weight": W_S1,
                "callStrike": s_call_p1,
                "putStrike": s_put_m1,
                "callPrime": p_s1_c,
                "putPrime": p_s1_p,
                "value": s1_val,
            },
            "strangle2": {
                "available": s2_val is not None,
                "weight": W_S2,
                "callStrike": s_call_p2,
                "putStrike": s_put_m2,
                "callPrime": p_s2_c,
                "putPrime": p_s2_p,
                "value": s2_val,
            },
        }

        # =========================================================
        # ÉTAPE 6/7 — Construire les puts puis choisir agressif/safe
        # =========================================================
        put_data: list[dict] = []
        for strike, tk in put_tickers:
            option_contract = valid_put_contracts.get(strike)
            q = _put_quotes(tk, option_contract, right)
            bid = q["bid"]
            mid = q["mid"]
            prime_used = q["primeUsed"]
            premium_yield = (
                (prime_used / strike)
                if (prime_used is not None and strike and strike > 0)
                else None
            )
            premium_vs_target = (
                prime_used - target_premium if prime_used is not None else None
            )
            premium_yield_on_underlying = (
                prime_used / float(underlying_price)
                if prime_used is not None and float(underlying_price) > 0
                else None
            )
            passes_min = bool(prime_used is not None and prime_used >= target_premium)
            is_below = bool(strike < lower_bound)
            distance_below = (lower_bound - strike) if is_below else None

            if not is_below:
                status = "rejected"
                reason = "above_or_equal_lower_bound"
            elif bid is None:
                status = "rejected"
                reason = "invalid_bid"
            elif q["ask"] is None:
                status = "rejected"
                reason = "invalid_ask"
            elif mid is None or mid <= 0:
                status = "rejected"
                reason = "invalid_mid"
            elif not passes_min:
                status = "rejected"
                if (
                    quick_gate_fast_reject
                    and aggressive_reference_strike is not None
                    and abs(float(strike) - float(aggressive_reference_strike)) < 1e-9
                ):
                    reason = "aggressive_below_min_premium_quick_gate"
                else:
                    reason = "premium_below_min"
            else:
                status = "kept"
                reason = "passes_min_premium"

            enrichment = {
                key: q.get(key)
                for key in _PUT_ENRICHMENT_KEYS
                if q.get(key) is not None
            }
            put_data.append(
                {
                    "strike": strike,
                    "bid": bid,
                    "ask": q["ask"],
                    "last": q["last"],
                    "close": q["close"],
                    "mid": mid,
                    "spread": q["spread"],
                    "spreadPct": q["spreadPct"],
                    "primeUsed": prime_used,
                    "premiumYield": premium_yield,
                    "targetPremiumRaw": target_premium_raw,
                    "targetPremium": target_premium,
                    "premiumVsTarget": premium_vs_target,
                    "premiumYieldOnUnderlying": premium_yield_on_underlying,
                    "passesMinPremium": passes_min,
                    "isBelowLowerBound": is_below,
                    "distanceBelowLowerBound": distance_below,
                    "status": status,
                    "reason": reason,
                    **enrichment,
                }
            )

        # Agressif : strike qualifié le plus haut sous lowerBound
        below = [p for p in put_data if p["isBelowLowerBound"]]
        aggressive_pc = (
            max(below, key=lambda p: p["strike"]) if below else None
        )

        # Pool safe : strictement sous l'agressif, quotes valides, bid >= targetPremium.
        safe_pool: list[dict] = []
        if aggressive_pc is not None:
            safe_pool = [
                p
                for p in below
                if p["strike"] < aggressive_pc["strike"]
                and p["bid"] is not None
                and p["ask"] is not None
                and p["mid"] is not None
                and p["mid"] > 0
                and p["passesMinPremium"]
            ]

        safe_pc: dict | None = None
        safe_selection_reason: str | None = None
        if safe_pool:
            if two_phase_enabled and progressive_safe_scan_enabled:
                # SAFE = contrat valide le plus défensif (strike le plus bas)
                # encore >= targetPremium au moment de l'arrêt de la descente.
                safe_pc = min(safe_pool, key=lambda p: p["strike"])
                safe_selection_reason = (
                    "below_aggressive_last_valid_above_target_max_guard"
                    if safe_scan_stopped_reason == "max_valid_puts_guard"
                    else "below_aggressive_most_defensive_above_target"
                )
            elif two_phase_enabled:
                safe_pc = min(
                    safe_pool,
                    key=lambda p: (
                        abs(float(p["primeUsed"]) - float(target_premium)),
                        -float(p["strike"]),
                    ),
                )
                safe_selection_reason = "below_aggressive_closest_premium_to_target"
            else:
                safe_pc = min(safe_pool, key=lambda p: p["strike"])
                safe_selection_reason = "below_aggressive_meets_min_premium"
        elif aggressive_pc is not None and aggressive_pc.get("passesMinPremium"):
            safe_pc = aggressive_pc
            safe_selection_reason = (
                "aggressive_promoted_to_safe_no_lower_acceptable_strike"
            )
        else:
            if aggressive_pc is not None:
                has_any_bid_below = any(p.get("bid") is not None for p in below)
                safe_selection_reason = "no_bid_ask" if not has_any_bid_below else "no_safe_candidate_meets_min_premium"
            else:
                safe_selection_reason = "no_put_below_lower_bound"

        # Marquer les statuts dans put_data
        if aggressive_pc is not None and safe_pc is not None and (
            aggressive_pc is safe_pc
        ):
            aggressive_pc["status"] = "aggressive_and_safe_selected"
            aggressive_pc["reason"] = "aggressive_promoted_to_safe_no_lower_acceptable_strike"
        else:
            if aggressive_pc is not None:
                if aggressive_pc.get("passesMinPremium"):
                    aggressive_pc["status"] = "aggressive_selected"
                    aggressive_pc["reason"] = "directly_below_lower_bound"
                else:
                    aggressive_pc["status"] = "agressif_rejected_for_min_premium"
                    aggressive_pc["reason"] = (
                        "aggressive_below_min_premium_quick_gate"
                        if quick_gate_fast_reject
                        else "premium_below_min"
                    )
            if safe_pc is not None and safe_pc is not aggressive_pc:
                safe_pc["status"] = "safe_selected"
                safe_pc["reason"] = safe_selection_reason or (
                    "below_aggressive_closest_premium_to_target"
                    if two_phase_enabled
                    else "below_aggressive_meets_min_premium"
                )

        if aggressive_pc is None:
            warnings.append("no_put_below_lower_bound")

        safe_spread_rescue_diag: dict | None = None
        if safe_pc is not None and is_safe_rejected_for_spread(safe_pc.get("spreadPct")):
            rescue_strikes = build_safe_rescue_strike_window(
                float(safe_pc["strike"]),
                [float(s) for s in strikes if s is not None],
            )
            existing_strikes = {float(p["strike"]) for p in put_data if p.get("strike") is not None}
            missing_rescue = [s for s in rescue_strikes if float(s) not in existing_strikes]
            for strike in missing_rescue:
                qc = valid_put_contracts.get(strike)
                if qc is None:
                    qc = _one_option(strike, "P")
                if qc is None:
                    rejected.append(
                        {
                            "role": "safe_spread_rescue",
                            "right": right,
                            "strike": strike,
                            "reason": "option_contract_not_qualified",
                        }
                    )
                    continue
                valid_put_contracts[strike] = qc
                tk = _req_mkt_data(qc, option_kind="put_candidate")
                requested_contracts.append(qc)
                put_tickers.append((strike, tk))
            if missing_rescue:
                wait_for_quotes(
                    ib,
                    [pt[1] for pt in put_tickers if pt[0] in missing_rescue],
                    has_valid_option_quote,
                    timeout_s=2.0,
                    poll_ms=100,
                )
                for strike in missing_rescue:
                    tk = next((t for s, t in put_tickers if s == strike), None)
                    if tk is None:
                        continue
                    option_contract = valid_put_contracts.get(strike)
                    q = _put_quotes(tk, option_contract, right)
                    bid = q["bid"]
                    mid = q["mid"]
                    prime_used = q["primeUsed"]
                    premium_yield = (
                        (prime_used / strike)
                        if (prime_used is not None and strike and strike > 0)
                        else None
                    )
                    passes_min = bool(prime_used is not None and prime_used >= target_premium)
                    is_below = bool(strike < lower_bound)
                    if not is_below:
                        status = "rejected"
                        reason = "above_or_equal_lower_bound"
                    elif bid is None:
                        status = "rejected"
                        reason = "invalid_bid"
                    elif q["ask"] is None:
                        status = "rejected"
                        reason = "invalid_ask"
                    elif mid is None or mid <= 0:
                        status = "rejected"
                        reason = "invalid_mid"
                    elif not passes_min:
                        status = "rejected"
                        reason = "premium_below_min"
                    else:
                        status = "kept"
                        reason = "passes_min_premium"
                    enrichment = {
                        key: q.get(key)
                        for key in _PUT_ENRICHMENT_KEYS
                        if q.get(key) is not None
                    }
                    put_data.append(
                        {
                            "strike": strike,
                            "bid": bid,
                            "ask": q["ask"],
                            "last": q["last"],
                            "close": q["close"],
                            "mid": mid,
                            "spread": q["spread"],
                            "spreadPct": q["spreadPct"],
                            "primeUsed": prime_used,
                            "premiumYield": premium_yield,
                            "targetPremiumRaw": target_premium_raw,
                            "targetPremium": target_premium,
                            "premiumVsTarget": (
                                prime_used - target_premium if prime_used is not None else None
                            ),
                            "premiumYieldOnUnderlying": (
                                prime_used / float(underlying_price)
                                if prime_used is not None and float(underlying_price) > 0
                                else None
                            ),
                            "passesMinPremium": passes_min,
                            "isBelowLowerBound": is_below,
                            "distanceBelowLowerBound": (lower_bound - strike) if is_below else None,
                            "status": status,
                            "reason": reason,
                            **enrichment,
                        }
                    )
            safe_pc, safe_spread_rescue_diag = attempt_safe_spread_rescue(
                safe_pc=safe_pc,
                aggressive_pc=aggressive_pc,
                put_data=put_data,
                strikes=strikes,
                lower_bound=lower_bound,
                target_premium=target_premium,
                spot=float(underlying_price),
            )
            if safe_pc is not None and safe_pc.get("safeSpreadRescueApplied"):
                safe_selection_reason = "safe_spread_rescue_local"

        def _selection_obj(pc: dict | None, sel_reason: str) -> dict | None:
            if pc is None:
                return None
            return {
                "strike": pc["strike"],
                "bid": pc["bid"],
                "ask": pc["ask"],
                "last": pc["last"],
                "close": pc["close"],
                "mid": pc["mid"],
                "spread": pc["spread"],
                "spreadPct": pc["spreadPct"],
                "primeUsed": pc["primeUsed"],
                "premiumYield": pc["premiumYield"],
                "targetPremiumRaw": pc["targetPremiumRaw"],
                "targetPremium": pc["targetPremium"],
                "premiumVsTarget": pc["premiumVsTarget"],
                "premiumYieldOnUnderlying": pc["premiumYieldOnUnderlying"],
                "passesMinPremium": pc["passesMinPremium"],
                "isBelowLowerBound": pc["isBelowLowerBound"],
                "distanceBelowLowerBound": pc["distanceBelowLowerBound"],
                "selectionReason": sel_reason,
                "conId": pc.get("conId"),
                "localSymbol": pc.get("localSymbol"),
                "tradingClass": pc.get("tradingClass"),
                "exchange": pc.get("exchange"),
                "currency": pc.get("currency"),
                "multiplier": pc.get("multiplier"),
                "impliedVolatility": pc.get("impliedVolatility"),
                "delta": pc.get("delta"),
                "gamma": pc.get("gamma"),
                "theta": pc.get("theta"),
                "vega": pc.get("vega"),
                "modelPrice": pc.get("modelPrice"),
                "modelGreeksTimestamp": pc.get("modelGreeksTimestamp"),
                "modelGreeksSource": pc.get("modelGreeksSource"),
                "mark": pc.get("mark"),
                "volume": pc.get("volume"),
                "optionVolume": pc.get("optionVolume"),
                "openInterest": pc.get("openInterest"),
                "putOpenInterest": pc.get("putOpenInterest"),
                "callOpenInterest": pc.get("callOpenInterest"),
                "quoteTimestamp": pc.get("quoteTimestamp"),
                # LOTB-EVIDENCE-BEGIN
                "quoteEvidence": pc.get("quoteEvidence"),
                "impliedVolatilitySource": pc.get("impliedVolatilitySource"),
                # LOTB-EVIDENCE-END
            }

        aggressive_obj = _selection_obj(
            aggressive_pc, "directly_below_lower_bound"
        )
        safe_obj = _selection_obj(safe_pc, safe_selection_reason or "")

        log_strike_window_debug(
            ticker=symbol,
            expiration=expiration,
            spot=float(underlying_price),
            expected_move=expected_move,
            lower_bound=lower_bound,
            upper_bound=upper_bound,
            two_phase_enabled=two_phase_enabled,
            two_phase_put_window=two_phase_put_window,
            strikes=strikes,
            chosen_put_strikes=chosen_put_strikes,
            aggressive_reference_strike=aggressive_reference_strike,
            safe_strike=safe_obj.get("strike") if safe_obj else None,
            aggressive_strike=aggressive_obj.get("strike") if aggressive_obj else None,
        )

        put_data.sort(
            key=lambda r: (r.get("strike") is None, -(r.get("strike") or 0))
        )
        rejected.sort(
            key=lambda r: (r.get("strike") is None, -(r.get("strike") or 0))
        )
        option_contracts_wait_set = [c for c in requested_contracts if c is not None and c is not underlying]
        cancel_market_data_safe(ib, option_contracts_wait_set)

        out = {
            "ok": True,
            "mode": "ibkr_readonly_shadow",
            "provider": "IBKR",
            "bridge": "ib_async",
            "readOnly": True,
            "canTrade": False,
            "startupFetchDisabled": True,
            "symbol": symbol,
            "expiration": expiration,
            "underlyingPrice": underlying_price,
            # LOTB-EVIDENCE-BEGIN
            "underlyingPriceSource": lotb_underlying_price_source,
            "underlyingPriceInput": lotb_underlying_price_input,
            "underlyingQuoteEvidence": lotb_underlying_quote_evidence,
            "quoteWindow": _lotb_quote_window(forensic_state),
            "quoteEvidenceSchemaVersion": QUOTE_EVIDENCE_SCHEMA_VERSION,
            # LOTB-EVIDENCE-END
            "method": "wheel_safe_aggressive_ibkr_shadow",
            "twoPhaseEnabled": two_phase_enabled,
            "quickPremiumGateEnabled": bool(two_phase_enabled and quick_premium_gate_enabled),
            "expectedMove": round(expected_move, 4),
            "lowerBound": round(lower_bound, 4),
            "upperBound": round(upper_bound, 4),
            "weightSumUsed": round(w_sum, 6),
            "minPremiumYield": MIN_PREMIUM_YIELD,
            "targetPremiumRaw": target_premium_raw,
            "targetPremium": target_premium,
            "expectedMoveContractsRequested": ibkr_call_metrics.get("expectedMoveContractsRequested", 0),
            "putCandidateContractsRequested": ibkr_call_metrics.get("putCandidateContractsRequested", 0),
            "strikesTestedCount": len(put_data),
            "validBidAskCount": sum(1 for p in put_data if p.get("bid") is not None and p.get("ask") is not None),
            "quotesReceivedCount": sum(1 for p in put_data if p.get("bid") is not None),
            "bestSafeBid": max((p["bid"] for p in below if p.get("bid") is not None), default=None),
            "strikeValidation": strike_validation,
            "expectedMoveComponents": em_components,
            "expectedMoveOptions": em_options_out,
            "aggressiveStrike": aggressive_obj,
            "safeStrike": safe_obj,
            "safeSelectionReason": safe_selection_reason,
            "safeSpreadRescue": safe_spread_rescue_diag,
            "putCandidates": put_data,
            "rejected": rejected,
            "warnings": warnings,
            "ibkrCallMetrics": None,
            "explanations": {
                "premiumRule": "primeUsed = bid; minimum = underlyingPrice * 0.5% par expiration",
                "aggressiveRule": "strike put directement sous la borne basse",
                "safeRule": (
                    (
                        "safe = contrat PUT valide le plus défensif (strike le plus bas) "
                        "encore >= targetPremium pendant la descente progressive; on cote "
                        "les vrais contrats un par un sous l'agressif et on arrête dès qu'un "
                        "passe sous targetPremium (ou au garde-fou maxValidPutContractsToProbe); "
                        "si aucun contrat valide sous l'agressif, l'agressif respectant "
                        "targetPremium devient safe"
                    )
                    if (two_phase_enabled and progressive_safe_scan_enabled)
                    else (
                        "safe = candidat sous l'agressif avec primeUsed la plus proche de targetPremium "
                        "(égalité -> strike le plus haut); si aucun et agressif respecte targetPremium, "
                        "l'agressif devient safe"
                    )
                    if two_phase_enabled
                    else (
                        "safe = plus bas strike sous l'agressif qui respecte targetPremium; "
                        "si aucun plus bas ne respecte et que l'agressif respecte, "
                        "l'agressif devient safe"
                    )
                ),
                "spreadRule": (
                    "spread affiché pour information; ne rejette pas à lui seul le "
                    "choix agressif/safe"
                ),
            },
        }
        approx = (
            _safe_int(ibkr_call_metrics.get("stockQualifyCalls"))
            + _safe_int(ibkr_call_metrics.get("optionQualifyCalls"))
            + _safe_int(ibkr_call_metrics.get("optionChainRequests"))
            + _safe_int(ibkr_call_metrics.get("stockMarketDataRequests"))
            + _safe_int(ibkr_call_metrics.get("optionMarketDataRequests"))
            + _safe_int(ibkr_call_metrics.get("cancelMarketDataCalls"))
        )
        ibkr_call_metrics["putCandidateContractsActuallyRequested"] = _safe_int(
            ibkr_call_metrics.get("putCandidateOptionRequests", 0)
        )
        ibkr_call_metrics["durationMs"] = round((time.monotonic() - started_at) * 1000)
        ibkr_call_metrics["approxIbkrCalls"] = approx
        ibkr_call_metrics["totalApproxCalls"] = approx
        out["ibkrCallMetrics"] = ibkr_call_metrics
        if wheel_dev_scan:
            out["devScanEnabled"] = True
            out["dataTradable"] = False
            out["ibkrDevDisplay"] = True
            put_missing = any(
                p.get("reason") in ("invalid_bid", "invalid_ask", "invalid_mid")
                for p in put_data
            )
            if aggressive_obj is None or safe_obj is None or put_missing:
                out["devIncompleteMarketData"] = True
                w = "DEV: données IBKR incomplètes"
                warns = list(out.get("warnings") or [])
                if w not in warns:
                    warns.append(w)
                out["warnings"] = warns
                qraw = out.get("qualityReasons")
                qr = list(qraw) if isinstance(qraw, list) else []
                if w not in qr:
                    qr.append(w)
                out["qualityReasons"] = qr
                sel = str(safe_selection_reason or "") or "scan_incomplete"
                _ibkr_dev_log(
                    symbol,
                    f"incomplete market data, displaying for dev only reason={sel}",
                )
        _emit(out)
        return 0
    except Exception as e:
        err = f"{type(e).__name__}: {e}" if str(e) else type(e).__name__
        if "timeout" in str(err).lower():
            ibkr_call_metrics["timeouts"] = 1
        if debug:
            err = err + " | " + traceback.format_exc().replace("\n", " ")
        _emit(
            _apply_dev_overlay(
                {
                    **base,
                    "connected": bool(getattr(ib, "isConnected", lambda: False)()),
                    "error": err,
                    "ibkrCallMetrics": {
                        **ibkr_call_metrics,
                        "durationMs": round((time.monotonic() - started_at) * 1000),
                        "approxIbkrCalls": (
                            _safe_int(ibkr_call_metrics.get("stockQualifyCalls"))
                            + _safe_int(ibkr_call_metrics.get("optionQualifyCalls"))
                            + _safe_int(ibkr_call_metrics.get("optionChainRequests"))
                            + _safe_int(ibkr_call_metrics.get("stockMarketDataRequests"))
                            + _safe_int(ibkr_call_metrics.get("optionMarketDataRequests"))
                            + _safe_int(ibkr_call_metrics.get("cancelMarketDataCalls"))
                        ),
                    },
                },
                incomplete_md=True,
                dev_display=True,
                sym_hint=symbol,
                log_suffix=err[:160],
            )
        )
        return 1
    finally:
        try:
            if ib.isConnected():
                seen = set()
                for c in requested_contracts:
                    cid = _safe_attr(c, "conId")
                    key = (
                        cid,
                        _safe_attr(c, "localSymbol"),
                        _safe_attr(c, "secType"),
                        _safe_attr(c, "strike"),
                    )
                    if key in seen:
                        continue
                    seen.add(key)
                    try:
                        _cancel_mkt_data(c)
                    except Exception:
                        pass
        except Exception:
            pass
        try:
            if ib.isConnected():
                ib.disconnect()
        except Exception:
            pass
        _FORENSIC_ATTACH_STATE = None


if __name__ == "__main__":
    raise SystemExit(main())

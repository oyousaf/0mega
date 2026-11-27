"""Kronos shadow forecaster.

A small HTTP sidecar that loads a Kronos model once and answers forecast
requests from the Omega engine. It never sees orders, positions or keys:
it receives candles and returns a distribution of future closes.

    POST /forecast  {"candles": [{"t": ms, "o", "h", "l", "c", "v"}...],
                     "intervalSec": 60, "predLen": 15, "samples": 16}
    GET  /health
"""

from __future__ import annotations

import json
import math
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(Path(os.environ.get("KRONOS_REPO", HERE / "vendor" / "Kronos"))))

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
import torch  # noqa: E402
from model import Kronos, KronosPredictor, KronosTokenizer  # noqa: E402

MODEL_ID = os.environ.get("KRONOS_MODEL", "NeoQuasar/Kronos-small")
TOKENIZER_ID = os.environ.get("KRONOS_TOKENIZER", "NeoQuasar/Kronos-Tokenizer-base")
MAX_CONTEXT = int(os.environ.get("KRONOS_MAX_CONTEXT", "512"))
HOST = os.environ.get("KRONOS_HOST", "127.0.0.1")
PORT = int(os.environ.get("KRONOS_PORT", "8765"))
TOKEN = os.environ.get("KRONOS_TOKEN", "")
MAX_SAMPLES = 64
MAX_PRED_LEN = 240

torch.set_num_threads(int(os.environ.get("KRONOS_THREADS", str(max(1, (os.cpu_count() or 2) // 2)))))

print(f"[kronos] loading {MODEL_ID} + {TOKENIZER_ID}", flush=True)
_tokenizer = KronosTokenizer.from_pretrained(TOKENIZER_ID)
_model = Kronos.from_pretrained(MODEL_ID)
_predictor = KronosPredictor(_model, _tokenizer, device=os.environ.get("KRONOS_DEVICE") or None, max_context=MAX_CONTEXT)
_lock = threading.Lock()  # one inference at a time; the model isn't re-entrant
print(f"[kronos] ready on {_predictor.device}", flush=True)


def forecast(body: dict) -> dict:
    candles = body.get("candles")
    if not isinstance(candles, list) or len(candles) < 32:
        raise ValueError("need at least 32 candles")

    interval = int(body.get("intervalSec", 60))
    pred_len = int(body.get("predLen", 15))
    samples = int(body.get("samples", 16))
    if not (1 <= pred_len <= MAX_PRED_LEN) or not (1 <= samples <= MAX_SAMPLES) or interval <= 0:
        raise ValueError("predLen, samples or intervalSec out of range")

    candles = candles[-MAX_CONTEXT:]
    df = pd.DataFrame(
        {
            "open": [float(c["o"]) for c in candles],
            "high": [float(c["h"]) for c in candles],
            "low": [float(c["l"]) for c in candles],
            "close": [float(c["c"]) for c in candles],
            "volume": [float(c.get("v") or 0) for c in candles],
        }
    )
    if not np.isfinite(df.values).all():
        raise ValueError("non-finite candle values")
    # Forex feeds report no volume; Kronos handles zeros but not a constant
    # non-zero column any better, so drop it entirely when it carries nothing.
    if df["volume"].abs().sum() == 0:
        df = df.drop(columns=["volume"])

    x_ts = pd.Series(pd.to_datetime([int(c["t"]) for c in candles], unit="ms", utc=True).tz_localize(None))
    last = x_ts.iloc[-1]
    y_ts = pd.Series([last + pd.Timedelta(seconds=interval * (k + 1)) for k in range(pred_len)])

    # Independent sample paths (predict() averages its samples, so batch
    # copies of the same series instead and keep every path).
    t0 = time.perf_counter()
    with _lock, torch.no_grad():
        paths = _predictor.predict_batch(
            df_list=[df] * samples,
            x_timestamp_list=[x_ts] * samples,
            y_timestamp_list=[y_ts] * samples,
            pred_len=pred_len,
            T=float(body.get("temperature", 1.0)),
            top_p=float(body.get("topP", 0.9)),
            sample_count=1,
            verbose=False,
        )
    latency_ms = (time.perf_counter() - t0) * 1000

    last_close = float(df["close"].iloc[-1])
    closes = np.array([p["close"].to_numpy(dtype=float) for p in paths])  # samples × pred_len
    final = closes[:, -1]
    rets = np.log(final / last_close)

    # Per-path realised volatility of the forecast bars, annualised to the
    # bar interval as a 365-day year (the caller can rescale).
    full = np.concatenate([np.full((samples, 1), last_close), closes], axis=1)
    step = np.diff(np.log(full), axis=1)
    bars_per_year = 365 * 24 * 3600 / interval
    vol = float(np.mean(np.std(step, axis=1, ddof=1)) * math.sqrt(bars_per_year)) if pred_len > 1 else None

    return {
        "model": MODEL_ID,
        "lastClose": last_close,
        "predLen": pred_len,
        "samples": samples,
        "targetTs": int(y_ts.iloc[-1].value // 1_000_000),
        "meanClose": float(final.mean()),
        "q10": float(np.quantile(final, 0.10)),
        "q50": float(np.quantile(final, 0.50)),
        "q90": float(np.quantile(final, 0.90)),
        "probUp": float((rets > 0).mean()),
        "expectedReturnBps": float(rets.mean() * 10_000),
        "predVolAnn": vol,
        "meanPath": [float(x) for x in closes.mean(axis=0)],
        "latencyMs": round(latency_ms, 1),
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "kronos-shadow/1"

    def _send(self, code: int, payload: dict) -> None:
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorised(self) -> bool:
        return not TOKEN or self.headers.get("Authorization") == f"Bearer {TOKEN}"

    def do_GET(self) -> None:  # noqa: N802
        if self.path != "/health":
            return self._send(404, {"error": "not found"})
        self._send(200, {"ok": True, "model": MODEL_ID, "device": str(_predictor.device), "maxContext": MAX_CONTEXT})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/forecast":
            return self._send(404, {"error": "not found"})
        if not self._authorised():
            return self._send(401, {"error": "unauthorised"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 2_000_000:
                raise ValueError("bad body size")
            body = json.loads(self.rfile.read(length))
            self._send(200, forecast(body))
        except (ValueError, KeyError, TypeError) as err:
            self._send(400, {"error": str(err)})
        except Exception as err:  # noqa: BLE001 - report, don't crash the server
            print(f"[kronos] forecast failed: {err!r}", flush=True)
            self._send(500, {"error": "forecast failed"})

    def log_message(self, fmt: str, *args) -> None:  # quieter than the default
        if os.environ.get("KRONOS_ACCESS_LOG"):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    print(f"[kronos] listening on http://{HOST}:{PORT}", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()

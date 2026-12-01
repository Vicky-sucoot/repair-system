"""美股、日股代號清單測試（不含價格；樣本格式取自實際回應）。"""
import json

from analysis import pipeline
from analysis.crawlers import global_quotes

SP500_HTML = """<table><tr><th>Symbol</th><th>Security</th><th>GICS Sector</th></tr>
<tr><td>AAPL</td><td>Apple Inc.</td><td>IT</td></tr><tr><td>BRK.B</td><td>Berkshire Hathaway</td><td>Financials</td></tr></table>
<table><tr><th>vte</th><th>x</th></tr><tr><td>a</td><td>b</td></tr></table>"""

NIKKEI_HTML = """<table><tr><th>コード</th><th>銘柄名</th><th>社名</th></tr>
<tr><td>285A</td><td>キオクシア</td><td>キオクシアホールディングス（株）</td></tr><tr><td>7203</td><td>トヨタ自動車</td><td>トヨタ自動車（株）</td></tr></table>
<table><tr><th>コード</th><th>銘柄名</th><th>社名</th></tr><tr><td>6758</td><td>ソニーグループ</td><td>ソニーグループ（株）</td></tr></table>"""


def test_parse_sp500_and_nikkei():
    assert global_quotes.parse_sp500(SP500_HTML) == [
        {"code": "AAPL", "name": "Apple Inc.", "market": "US"}, {"code": "BRK-B", "name": "Berkshire Hathaway", "market": "US"}]
    assert [(i["code"], i["name"]) for i in global_quotes.parse_nikkei(NIKKEI_HTML)] == [
        ("285A.T", "キオクシア"), ("7203.T", "トヨタ自動車"), ("6758.T", "ソニーグループ")]


def test_fetch_all_merges_lists_extras_and_aliases(monkeypatch):
    class Resp:
        def __init__(self, text):
            self.text = text

    pages = {global_quotes.SP500_URL: SP500_HTML, global_quotes.NIKKEI_URL: NIKKEI_HTML}
    monkeypatch.setattr(global_quotes.http, "get", lambda url, **k: Resp(pages[url]))
    items = {i["code"]: i for i in global_quotes.fetch_all()}
    assert items["AAPL"] == {"code": "AAPL", "name": "Apple Inc.", "market": "US", "alias": "蘋果"}
    assert items["7203.T"]["name"] == "トヨタ自動車" and items["7203.T"]["market"] == "JP"
    assert items["VOO"]["name"] == "Vanguard S&P 500 ETF" and items["VOO"]["alias"] == "先鋒標普500"
    assert items["1321.T"]["market"] == "JP"
    assert all("close" not in i for i in items.values())  # 不含價格


def test_fetch_all_keeps_fixed_lists_when_sources_fail(monkeypatch):
    def boom(url, **k):
        raise RuntimeError("timeout")

    monkeypatch.setattr(global_quotes.http, "get", boom)
    codes = {i["code"] for i in global_quotes.fetch_all()}
    assert {"VOO", "QQQ", "TSM", "1321.T"} <= codes and "AAPL" not in codes


def test_export_quotes_without_global_prices_and_fallback(tmp_path):
    path = tmp_path / "quotes.json"
    tw = [{"code": "2330", "name": "台積電", "market": "TWSE", "close": 2215.0, "change": -135.0, "date": "2026-11-16"}]
    us = [{"code": "AAPL", "name": "Apple Inc.", "market": "US", "alias": "蘋果"}]
    pipeline.export_quotes(path, tw, us)
    pipeline.export_quotes(path, tw, [])  # 美股這次沒抓到 → 沿用上一版
    q = json.loads(path.read_text(encoding="utf-8"))
    assert q["quotes"]["AAPL"] == ["Apple Inc.", "US", None, None]
    assert q["quotes"]["2330"] == ["台積電", "TWSE", 2215.0, -135.0]
    assert q["dates"] == {"TWSE": "2026-11-16"} and q["aliases"] == {"AAPL": "蘋果"}


def test_parse_cnyes_quotes_and_add_us_prices(monkeypatch):
    # 取自鉅亨網實際回應節錄（欄位 6 最新價、11 漲跌、200007 報價時間）
    payload = {"statusCode": 200, "data": [
        {"0": "USS:AAPL:STOCK", "6": 354.0, "11": -4.54, "200007": 1796072401, "200009": "蘋果"},
        {"0": "USS:BRK.B:STOCK", "6": 574.12, "11": -6.67, "200007": 1796072404},
        {"0": "USS:BAD:STOCK", "6": None},
        {"0": "GI:SOX:INDEX", "6": 9610.6},
    ]}
    quotes = global_quotes.parse_cnyes_quotes(payload)
    assert quotes == {"AAPL": {"close": 354.0, "change": -4.54, "date": "2026-11-30"},
                      "BRK-B": {"close": 574.12, "change": -6.67, "date": "2026-11-30"}}
    assert global_quotes.cnyes_symbol("BRK-B") == "USS:BRK.B:STOCK"

    calls = []

    class Resp:
        def json(self):
            return payload

    def fake_get(url, **kwargs):
        calls.append(url)
        if "MSFT" in url:
            raise RuntimeError("timeout")
        return Resp()

    monkeypatch.setattr(global_quotes.http, "get", fake_get)
    monkeypatch.setattr(global_quotes, "CNYES_BATCH", 2)
    items = [{"code": "AAPL", "market": "US"}, {"code": "BRK-B", "market": "US"}, {"code": "MSFT", "market": "US"},
             {"code": "7203.T", "market": "JP"}]
    assert global_quotes.add_us_prices(items) == 2
    assert len(calls) == 2 and "USS:AAPL:STOCK,USS:BRK.B:STOCK" in calls[0]
    assert items[0]["close"] == 354.0 and "close" not in items[2] and "close" not in items[3]

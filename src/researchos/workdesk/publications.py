"""Search public Crossref bibliography and open a DOI's deposited metadata."""
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import build_opener, HTTPRedirectHandler, Request


ENDPOINT = "https://api.crossref.org/works"
DOI = re.compile(r"10\.[0-9]{4,9}/[^\s\x00-\x1f\x7f]+", re.IGNORECASE)


class _FixedEndpoint(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def _record(item):
    doi = item.get("DOI", "")
    if not DOI.fullmatch(doi):
        raise ValueError("Crossref 返回的记录缺少有效 DOI。")
    date = item.get("published", {}).get("date-parts") or [[]]
    authors = [name.get("name") or " ".join(filter(None, (name.get("given"), name.get("family"))))
               for name in item.get("author", [])]
    key = quote(doi, safe="")
    return {"doi": doi, "title": next(iter(item.get("title") or []), ""),
            "authors": [name for name in authors if name], "year": date[0][0] if date[0] else None,
            "type": item.get("type", ""), "url": "https://doi.org/" + quote(doi, safe="/"),
            "record_url": ENDPOINT + "/" + key}


def publications(args):
    if set(args) not in ({"query"}, {"doi"}) or any(len(v) != 1 for v in args.values()):
        raise ValueError("请选择一次书目查询或一条 DOI 记录。")
    field, = args
    value = args[field][0].strip()
    if not value or len(value) > 400 or any(ord(c) < 32 for c in value):
        raise ValueError("请输入 1–400 字的检索词或 DOI。")
    if field == "doi":
        if not DOI.fullmatch(value):
            raise ValueError("请输入有效的 DOI。")
        url = ENDPOINT + "/" + quote(value, safe="")
    else:
        url = ENDPOINT + "?" + urlencode({"query.bibliographic": value, "rows": 6,
                                         "select": "DOI,title,author,published,type"})
    req = Request(url, headers={"Accept": "application/json", "User-Agent": "Workdesk/2.0 (bibliographic lookup)"})
    try:
        with build_opener(_FixedEndpoint).open(req, timeout=12) as response:
            raw = response.read(2_000_001)
        if len(raw) > 2_000_000:
            raise ValueError("Crossref 记录过大，请缩小检索范围。")
        result = json.loads(raw)["message"]
        records = [_record(item) for item in (result["items"] if field == "query" else [result])]
    except HTTPError as exc:
        raise ValueError(f"Crossref 返回 HTTP {exc.code}，未取得书目。") from None
    except (OSError, URLError, TimeoutError):
        raise ValueError("Crossref 连接失败，请检查网络后重试。") from None
    except (KeyError, TypeError, AttributeError, IndexError, json.JSONDecodeError):
        raise ValueError("Crossref 返回的书目格式无效。") from None
    if field == "doi" and records[0]["doi"].casefold() != value.casefold():
        raise ValueError("Crossref 记录与选定 DOI 不符。")
    return {"provider": "Crossref", "scope": "metadata", "query": value, "records": records}

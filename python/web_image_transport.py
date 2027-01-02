import base64
import json
import os
import sys
from urllib.parse import urlsplit
from urllib.request import getproxies

MAX_BYTES = 32 * 1024 * 1024


def configured_proxy():
    proxies = getproxies()
    proxy = os.environ.get("MAGPIE_GPTFREE_PROXY") or proxies.get("https") or proxies.get("http") or proxies.get("all")
    if not proxy:
        return None
    if "://" not in proxy:
        proxy = "http://" + proxy
    try:
        parsed = urlsplit(proxy)
        if (parsed.scheme not in ("http", "https", "socks5", "socks5h") or not parsed.hostname
                or any(char in proxy for char in "\r\n")):
            raise ValueError()
        parsed.port
    except ValueError:
        raise ValueError("network-configuration") from None
    return proxy


def session_options():
    proxy = configured_proxy()
    return {"impersonate": "chrome136", "default_headers": False, "trust_env": False,
            **({"proxy": proxy} if proxy else {})}


def allowed_url(raw):
    value = urlsplit(raw)
    host = value.hostname or ""
    return (value.scheme == "https" and not value.username and not value.password
            and not value.port and not value.fragment
            and (host == "chatgpt.com" or host.endswith(".oaiusercontent.com")
                 or host.endswith(".blob.core.windows.net")))


def exchange(session, value):
    url = value.get("url", "")
    method = value.get("method", "GET")
    if not allowed_url(url) or method not in {"GET", "POST", "PUT"}:
        raise ValueError("Unsupported destination")
    headers = dict(value.get("headers", []))
    if urlsplit(url).hostname != "chatgpt.com" and any(
            key.lower() in {"authorization", "cookie", "chatgpt-account-id", "oai-device-id"}
            or key.lower().startswith("openai-sentinel-") for key in headers):
        raise ValueError("Credentials must not leave ChatGPT")
    payload = value.get("body")
    data = base64.b64decode(payload, validate=True) if payload is not None else None
    if data is not None and len(data) > MAX_BYTES:
        raise ValueError("Request too large")
    response = session.request(method, url, headers=headers, data=data, timeout=(30, 280),
                               allow_redirects=False, stream=True)
    try:
        chunks = []
        total = 0
        for chunk in response.iter_content():
            total += len(chunk)
            if total > MAX_BYTES:
                raise ValueError("Response too large")
            chunks.append(chunk)
        excluded = {"content-encoding", "content-length", "transfer-encoding", "connection"}
        return {"id": value["id"], "status": response.status_code,
                "headers": [[key, item] for key, item in response.headers.multi_items()
                            if key.lower() not in excluded],
                "body": base64.b64encode(b"".join(chunks)).decode("ascii")}
    finally:
        response.close()


def main():
    from curl_cffi import requests
    with requests.Session(**session_options()) as session:
        while True:
            line = sys.stdin.buffer.readline(MAX_BYTES * 2 + 1)
            if not line:
                return
            value = {}
            try:
                if len(line) > MAX_BYTES * 2 or not line.endswith(b"\n"):
                    return
                value = json.loads(line)
                result = exchange(session, value)
            except Exception:
                result = {"id": value.get("id"), "error": "web_transport_failed"}
            sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()

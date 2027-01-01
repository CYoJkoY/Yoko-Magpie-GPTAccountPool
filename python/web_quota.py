import base64
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
import uuid
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from urllib.parse import parse_qs, urlencode, urljoin, urlparse
from urllib.request import getproxies

AUTH = "https://auth.openai.com"
CLIENT = "app_2SKx67EdpoN0G6j64rFvigXD"
CALLBACK = "https://platform.openai.com/auth/callback"
AUTH_CLIENT = "eyJuYW1lIjoiYXV0aDAtc3BhLWpzIiwidmVyc2lvbiI6IjEuMjEuMCJ9"
MAX_BODY = 1024 * 1024


class PageText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hidden = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "template"):
            self.hidden += 1

    def handle_endtag(self, tag):
        if tag in ("script", "style", "template") and self.hidden:
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


class Failure(Exception):
    def __init__(self, status, issue, retry_after=None):
        self.status = status
        self.issue = issue
        self.retry_after = retry_after


def totp_code(secret, timestamp):
    normalized = "".join(secret.split()).upper().rstrip("=")
    if not 8 <= len(normalized) <= 512:
        raise Failure("reauth-required", "login-failed")
    try:
        key = base64.b32decode(normalized + "=" * (-len(normalized) % 8))
    except Exception:
        raise Failure("reauth-required", "login-failed") from None
    digest = hmac.new(key, (int(timestamp) // 30).to_bytes(8, "big"), hashlib.sha1).digest()
    offset = digest[-1] & 15
    number = (int.from_bytes(digest[offset:offset + 4], "big") & 0x7fffffff) % 1000000
    return str(number).zfill(6)


def token_email(token):
    try:
        segment = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4)))
        email = claims.get("email") or claims.get("https://api.openai.com/profile", {}).get("email")
        return email.strip().lower() if isinstance(email, str) else None
    except Exception:
        return None


def configured_proxy():
    proxies = getproxies()
    proxy = os.environ.get("MAGPIE_GPTFREE_PROXY") or proxies.get("https") or proxies.get("http") or proxies.get("all")
    if proxy:
        if "://" not in proxy:
            proxy = "http://" + proxy
        parsed = urlparse(proxy)
        if parsed.scheme not in ("http", "https", "socks5", "socks5h") or not parsed.hostname or any(char in proxy for char in "\r\n"):
            raise Failure("transient-error", "network-configuration")
        try:
            parsed.port
        except ValueError:
            raise Failure("transient-error", "network-configuration") from None
    return proxy


class WebQuota:
    def __init__(self, session, clock=time.time):
        self.session = session
        self.clock = clock
        self.device = str(uuid.uuid4())

    def request(self, method, url, **options):
        body = bytearray()
        overflow = False

        def receive(chunk):
            nonlocal overflow
            if len(body) + len(chunk) > MAX_BODY:
                overflow = True
                return 0
            body.extend(chunk)
            return len(chunk)

        try:
            response = self.session.request(method, url, allow_redirects=False, timeout=30,
                                            content_callback=receive, **options)
        except Exception:
            raise Failure("unsupported-response", "unsupported-response") if overflow else Failure("transient-error", "transient-error") from None
        try:
            value = json.loads(body)
        except Exception:
            value = None
        text = body.decode("utf-8", errors="replace").lower()
        page = PageText()
        page.feed(text)
        visible = " ".join(" ".join(page.parts).split())
        challenge_header = any(name.lower() == "cf-mitigated" and str(value).lower() == "challenge"
                               for name, value in response.headers.items())
        if challenge_header or any(marker in visible for marker in (
                "verify you are human", "verify that you are human", "just a moment", "cf-chl-", "challenge-platform")):
            raise Failure("blocked", "verification-required")
        if response.status_code >= 400:
            if "unsupported_country" in text:
                raise Failure("blocked", "region-unsupported")
            if any(marker in text for marker in ("captcha", "sentinel", "verification_required")):
                raise Failure("blocked", "verification-required")
            if response.status_code == 429:
                retry = response.headers.get("retry-after", "")
                try:
                    seconds = int(retry) if retry.isdigit() else int(parsedate_to_datetime(retry).timestamp() - self.clock())
                    retry_after = datetime.fromtimestamp(self.clock() + min(86400, max(1, seconds)), timezone.utc).isoformat()
                except (ValueError, TypeError, OverflowError):
                    retry_after = None
                raise Failure("rate-limited", "rate-limited", retry_after)
            if response.status_code >= 500:
                raise Failure("transient-error", "transient-error")
            raise Failure("reauth-required", "login-failed") if url.startswith(AUTH) else Failure("blocked", "access-denied")
        return response, value

    def login(self, account):
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        state = secrets.token_urlsafe(32)
        params = {"issuer": AUTH, "client_id": CLIENT, "audience": "https://api.openai.com/v1", "redirect_uri": CALLBACK,
                  "device_id": self.device, "screen_hint": "login_or_signup", "max_age": "0", "login_hint": account["email"],
                  "scope": "openid profile email offline_access", "response_type": "code", "response_mode": "query",
                  "state": state, "nonce": secrets.token_urlsafe(32), "code_challenge": challenge, "code_challenge_method": "S256",
                  "auth0Client": AUTH_CLIENT}
        self.session.cookies.set("oai-did", self.device, domain="auth.openai.com")
        url = AUTH + "/api/accounts/authorize?" + urlencode(params)
        for attempt in range(8):
            response, unused = self.request("GET", url)
            if response.status_code == 200:
                break
            if response.status_code not in (301, 302, 303, 307, 308):
                raise Failure("blocked", "verification-required")
            url = urljoin(url, response.headers.get("location", ""))
            parsed = urlparse(url)
            if parsed.scheme != "https" or parsed.netloc != "auth.openai.com":
                raise Failure("blocked", "verification-required")
        else:
            raise Failure("blocked", "verification-required")
        headers = {"accept": "application/json", "content-type": "application/json", "origin": AUTH,
                   "referer": AUTH + "/log-in/password", "oai-device-id": self.device}
        response, value = self.request("POST", AUTH + "/api/accounts/password/verify", headers=headers,
                                       json={"password": account["password"]})
        if not isinstance(value, dict):
            raise Failure("unsupported-response", "unsupported-response")
        page = value.get("page") if isinstance(value.get("page"), dict) else {}
        if page.get("type") == "mfa_challenge":
            payload = page.get("payload") if isinstance(page.get("payload"), dict) else {}
            factors = payload.get("factors") if isinstance(payload.get("factors"), list) else []
            factor = payload.get("factor_id") or next((item.get("id") for item in factors
                                                       if isinstance(item, dict) and item.get("type") == "totp"), None)
            if not isinstance(factor, str) or not factor or not account.get("totp"):
                raise Failure("login-required", "interaction-required")
            headers["referer"] = AUTH + "/mfa-challenge/" + factor
            response, value = self.request("POST", AUTH + "/api/accounts/mfa/verify", headers=headers,
                                           json={"id": factor, "type": "totp", "code": totp_code(account["totp"], self.clock())})
        if not isinstance(value, dict):
            raise Failure("unsupported-response", "unsupported-response")
        callback = urlparse(value.get("continue_url") or "")
        query = parse_qs(callback.query)
        if callback.scheme != "https" or callback.netloc != "platform.openai.com" or callback.path != "/auth/callback":
            raise Failure("login-required", "interaction-required")
        if query.get("state") != [state] or len(query.get("code", [])) != 1 or not query["code"][0]:
            raise Failure("identity-mismatch", "identity-mismatch")
        response, tokens = self.request("POST", AUTH + "/api/accounts/oauth/token",
                                        headers={"accept": "application/json", "content-type": "application/json",
                                                 "origin": "https://platform.openai.com", "referer": "https://platform.openai.com/", "auth0-client": AUTH_CLIENT},
                                        json={"client_id": CLIENT, "code_verifier": verifier, "grant_type": "authorization_code",
                                              "code": query["code"][0], "redirect_uri": CALLBACK})
        if not isinstance(tokens, dict) or not isinstance(tokens.get("access_token"), str) or not 1 <= len(tokens["access_token"]) <= 32768:
            raise Failure("unsupported-response", "unsupported-response")
        if token_email(tokens.get("id_token", "")) != account["email"].lower():
            raise Failure("identity-mismatch", "identity-mismatch")
        credentials = {"webAccessToken": tokens["access_token"]}
        expires = tokens.get("expires_in")
        if type(expires) in (int, float) and 0 < expires <= 31536000:
            credentials["webExpiresAt"] = datetime.fromtimestamp(self.clock() + expires, timezone.utc).isoformat()
        return credentials

    def quota(self, token, email):
        identity = token_email(token)
        if identity is None:
            response, value = self.request("GET", "https://chatgpt.com/backend-api/me", headers={"Authorization": "Bearer " + token})
            identity = value.get("email", "").lower() if isinstance(value, dict) else None
        if identity != email.lower():
            raise Failure("identity-mismatch", "identity-mismatch")
        response, value = self.request("POST", "https://chatgpt.com/backend-api/conversation/init",
                                       headers={"Authorization": "Bearer " + token, "content-type": "application/json",
                                                "origin": "https://chatgpt.com", "referer": "https://chatgpt.com/",
                                                "OAI-Device-Id": self.device, "OAI-Session-Id": str(uuid.uuid4()), "OAI-Language": "zh-CN"},
                                       json={"gizmo_id": None, "requested_default_model": None, "conversation_id": None,
                                             "timezone_offset_min": -int(time.localtime().tm_gmtoff / 60) if hasattr(time.localtime(), "tm_gmtoff") else int(time.timezone / 60)})
        if response.status_code != 200 or not isinstance(value, dict):
            raise Failure("unsupported-response", "unsupported-response")
        limits = value.get("limits_progress")
        if limits is None:
            return {}
        if not isinstance(limits, list):
            raise Failure("unsupported-response", "unsupported-response")
        return {"limits_progress": [{key: item[key] for key in ("feature_name", "remaining", "reset_after") if key in item}
                                    for item in limits if isinstance(item, dict) and item.get("feature_name") == "image_gen"]}

    def run(self, account):
        try:
            if account["action"] == "quota":
                if not account.get("accessToken"):
                    raise Failure("login-required", "missing-credentials")
                return {"quota": self.quota(account["accessToken"], account["email"])}
            if not account.get("password"):
                raise Failure("login-required", "missing-credentials")
            return {"credentials": self.login(account)}
        except Failure as failure:
            return {"status": failure.status, "quotaIssue": failure.issue,
                    **({"retryAfter": failure.retry_after} if failure.retry_after else {})}


def main():
    try:
        raw = sys.stdin.buffer.read(131073)
        if len(raw) > 131072:
            raise Failure("unsupported-response", "unsupported-response")
        account = json.loads(raw)
        if not isinstance(account, dict) or account.get("action") not in ("login", "quota") or not isinstance(account.get("email"), str) or not 1 <= len(account["email"]) <= 254:
            raise Failure("unsupported-response", "unsupported-response")
        for key, limit in (("password", 4096), ("totp", 4096), ("accessToken", 32768)):
            if key in account and (not isinstance(account[key], str) or len(account[key]) > limit):
                raise Failure("unsupported-response", "unsupported-response")
        from curl_cffi import requests
        proxy = configured_proxy()
        with requests.Session(impersonate="chrome", verify=True, trust_env=False, **({"proxy": proxy} if proxy else {})) as session:
            value = WebQuota(session).run(account)
    except Failure as failure:
        value = {"status": failure.status, "quotaIssue": failure.issue}
    except Exception:
        value = {"status": "transient-error", "quotaIssue": "transient-error"}
    print(json.dumps(value, allow_nan=False))


if __name__ == "__main__":
    main()

import base64
import importlib.util
import io
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

spec = importlib.util.spec_from_file_location("web_quota", Path(__file__).parents[1] / "python" / "web_quota.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

EMAIL = "synthetic@example.org"
NOW = 1798804800


def token(email=EMAIL):
    payload = base64.urlsafe_b64encode(json.dumps({"email": email}).encode()).decode().rstrip("=")
    return "synthetic." + payload + ".synthetic"


class Session:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []
        self.cookies = SimpleNamespace(set=lambda *args, **kwargs: None)

    def request(self, method, url, **options):
        self.calls.append((method, url, options))
        status, value, headers = self.handler(method, url, options)
        body = value.encode() if isinstance(value, str) else json.dumps(value).encode()
        options["content_callback"](body)
        return SimpleNamespace(status_code=status, headers=headers)


class WebQuotaTests(unittest.TestCase):
    def worker(self, handler, **kwargs):
        session = Session(handler)
        worker = module.WebQuota(session, clock=lambda: NOW, **kwargs)
        return worker, session, {}

    def login_handler(self, mfa=False, bad_state=False, wrong_email=False, callback_host="platform.openai.com"):
        state = None

        def handler(method, url, options):
            nonlocal state
            if "/authorize?" in url:
                params = parse_qs(urlparse(url).query)
                state = params["state"][0]
                self.assertEqual(params["client_id"], [module.CLIENT])
                self.assertEqual(params["code_challenge_method"], ["S256"])
                self.assertEqual(params["redirect_uri"], [module.CALLBACK])
                return 200, "official sign in", {}
            callback = f"https://{callback_host}/auth/callback?state={'bad' if bad_state else state}&code=fixture-code"
            if url.endswith("/password/verify"):
                if mfa:
                    return 200, {"page": {"type": "mfa_challenge", "payload": {"factors": [{"id": "fixture-factor", "type": "totp"}]}}}, {}
                return 200, {"continue_url": callback}, {}
            if url.endswith("/mfa/verify"):
                self.assertEqual(options["json"]["id"], "fixture-factor")
                self.assertRegex(options["json"]["code"], r"^\d{6}$")
                return 200, {"continue_url": callback}, {}
            if url.endswith("/oauth/token"):
                return 200, {"access_token": token("other@example.org" if wrong_email else EMAIL),
                             "id_token": token("other@example.org" if wrong_email else EMAIL), "expires_in": 3600}, {}
            raise AssertionError("unexpected endpoint")

        return handler

    def test_standard_login_with_and_without_totp(self):
        for mfa in (False, True):
            worker, session, options = self.worker(self.login_handler(mfa=mfa))
            value = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password", "totp": base64.b32encode(b"fixture-totp-key").decode()})
            self.assertEqual(value["credentials"]["webAccessToken"], token())
            self.assertIn("webExpiresAt", value["credentials"])
            self.assertEqual(len(session.calls), 4 if mfa else 3)
            self.assertTrue(all(call[2]["allow_redirects"] is False for call in session.calls))

    def test_totp_uses_standard_rfc_vector(self):
        secret = base64.b32encode(b"12345678901234567890").decode()
        self.assertEqual(module.totp_code(secret, 59), "287082")

    def test_state_identity_and_external_callback_rejected_before_persistence(self):
        for options in ({"bad_state": True}, {"wrong_email": True}, {"callback_host": "untrusted.example"}):
            worker, session, unused = self.worker(self.login_handler(**options))
            value = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password"})
            self.assertNotIn("credentials", value)
            self.assertTrue(all("untrusted.example" not in call[1] for call in session.calls))

    def test_official_verification_and_region_stop_before_password(self):
        for status, value, issue in [(200, "cf-chl-challenge-platform", "verification-required"),
                                     (403, {"error": "unsupported_country_region_territory"}, "region-unsupported")]:
            worker, session, unused = self.worker(lambda *args: (status, value, {}))
            result = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password"})
            self.assertEqual(result["quotaIssue"], issue)
            self.assertEqual(len(session.calls), 1)

    def test_authorize_redirect_never_sends_credentials_official_host(self):
        worker, session, unused = self.worker(lambda *args: (302, "", {"location": "https://untrusted.example/capture"}))
        result = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password"})
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(len(session.calls), 1)

    def test_visible_challenges_and_response_header_stop_before_password(self):
        responses = [
            (200, '<html><script src="/cdn-cgi/challenge-platform/test.js"></script><h1>Verify <span>that you are</span> human</h1><input type="password"></html>', {}),
            (200, '<html><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/test.js"></script></html>', {}),
            (200, '<html><input type="password"></html>', {"Cf-Mitigated": "challenge"}),
            (403, {"error": "sentinel_verification_required"}, {}),
            (403, {"error": "captcha_required"}, {}),
        ]
        for response in responses:
            with self.subTest(response=response):
                worker, session, unused = self.worker(lambda *args: response)
                result = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password"})
                self.assertEqual(result["quotaIssue"], "verification-required")
                self.assertEqual(len(session.calls), 1)

    def test_normal_password_page_with_passive_challenge_scripts_allows_standard_login(self):
        for mfa in (False, True):
            with self.subTest(mfa=mfa):
                login = self.login_handler(mfa=mfa)

                def handler(method, url, options):
                    response = login(method, url, options)
                    if method == "GET":
                        return 200, '''<html><title>Sign in</title>
                            <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>
                            <script>const message = "verify you are human";</script>
                            <style>.cf-chl-container { display: none; }</style>
                            <template>verify you are human</template>
                            <!-- cf-chl-placeholder -->
                            <form><input type="password"></form></html>''', {}
                    return response

                worker, session, unused = self.worker(handler)
                result = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password",
                                     "totp": base64.b32encode(b"fixture-totp-key").decode()})
                encoded = result["credentials"]["webAccessToken"].split(".")[1]
                claims = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
                self.assertEqual(claims["email"], EMAIL)
                self.assertIn("webExpiresAt", result["credentials"])
                self.assertEqual(len(session.calls), 4 if mfa else 3)

    def test_missing_mfa_requires_official_interaction_not_bypass(self):
        worker, session, unused = self.worker(self.login_handler(mfa=True))
        result = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password"})
        self.assertEqual(result["quotaIssue"], "interaction-required")
        self.assertEqual(len(session.calls), 2)

    def test_passive_security_script_is_not_misreported_as_an_active_challenge(self):
        def handler(method, url, options):
            if method == "GET":
                return 200, '<html><script src="https://sentinel.openai.com/static.js"></script></html>', {}
            return 401, {"error": "incorrect credentials"}, {}

        worker, session, unused = self.worker(handler)
        value = worker.run({"action": "login", "email": EMAIL, "password": "fixture-password"})
        self.assertEqual(value["quotaIssue"], "login-failed")
        self.assertEqual(len(session.calls), 2)

    def test_quota_calls_only_conversation_init_and_returns_sanitized_image_limit(self):
        progress = [{"feature_name": "image_gen", "remaining": 3, "reset_after": "2027-01-02T00:00:00Z", "untrusted": "discard"},
                    {"feature_name": "other", "remaining": 900}]
        worker, session, unused = self.worker(lambda *args: (200, {"limits_progress": progress, "other": "discard"}, {}))
        value = worker.run({"action": "quota", "email": EMAIL, "accessToken": token()})
        self.assertEqual(value, {"quota": {"limits_progress": [{"feature_name": "image_gen", "remaining": 3, "reset_after": "2027-01-02T00:00:00Z"}]}})
        self.assertEqual(len(session.calls), 1)
        self.assertEqual(session.calls[0][1], "https://chatgpt.com/backend-api/conversation/init")
        self.assertEqual(session.calls[0][2]["json"]["conversation_id"], None)

    def test_quota_identity_mismatch_sends_no_request(self):
        worker, session, unused = self.worker(lambda *args: self.fail("must not make requests"))
        result = worker.run({"action": "quota", "email": EMAIL, "accessToken": token("other@example.org")})
        self.assertEqual(result["status"], "identity-mismatch")
        self.assertEqual(len(session.calls), 0)

    def test_unreported_quota_is_not_fabricated_as_zero(self):
        for progress in (None, [], [{"feature_name": "other", "remaining": 10}]):
            worker, session, unused = self.worker(lambda *args: (200, {"limits_progress": progress}, {}))
            result = worker.run({"action": "quota", "email": EMAIL, "accessToken": token()})
            self.assertNotIn("remaining", json.dumps(result))

    def test_rate_limit_has_bounded_retry_date(self):
        worker, session, unused = self.worker(lambda *args: (429, {}, {"retry-after": "300"}))
        result = worker.run({"action": "quota", "email": EMAIL, "accessToken": token()})
        self.assertEqual(result["status"], "rate-limited")
        self.assertIn("retryAfter", result)
        self.assertEqual(len(session.calls), 1)

    def test_large_response_is_rejected_without_echoing_it(self):
        worker, session, unused = self.worker(lambda *args: (200, "x" * (module.MAX_BODY + 1), {}))
        value = worker.run({"action": "quota", "email": EMAIL, "accessToken": token()})
        self.assertEqual(value["quotaIssue"], "unsupported-response")

    def test_proxy_uses_only_explicit_configuration_and_preserves_tls(self):
        with patch.dict(module.os.environ, {}, clear=True), patch.object(module, "getproxies", return_value={"https": "127.0.0.1:7890"}):
            self.assertEqual(module.configured_proxy(), "http://127.0.0.1:7890")
        with patch.dict(module.os.environ, {"MAGPIE_GPTFREE_PROXY": "socks5h://127.0.0.1:1080"}):
            self.assertEqual(module.configured_proxy(), "socks5h://127.0.0.1:1080")
        with patch.dict(module.os.environ, {"MAGPIE_GPTFREE_PROXY": "file:///untrusted"}), self.assertRaises(module.Failure):
            module.configured_proxy()

    def test_invalid_input_never_leaks_secrets_to_stdout(self):
        output = io.StringIO()
        with patch.object(module.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(b'{"action":"unsafe", "password":"fixture-private"}'))), patch.object(module.sys, "stdout", output):
            module.main()
        self.assertNotIn("fixture-private", output.getvalue())
        self.assertEqual(json.loads(output.getvalue())["status"], "unsupported-response")


if __name__ == "__main__":
    unittest.main()

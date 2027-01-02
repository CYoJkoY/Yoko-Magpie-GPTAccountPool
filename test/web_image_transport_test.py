import base64
import importlib.util
import pathlib
import unittest
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / "python" / "web_image_transport.py"
spec = importlib.util.spec_from_file_location("web_image_transport", path)
transport = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transport)


class Headers:
    def multi_items(self):
        return [("content-type", "image/png"), ("content-encoding", "gzip"),
                ("content-length", "123"), ("set-cookie", "session=private")]


class Response:
    status_code = 200
    headers = Headers()
    closed = False

    def iter_content(self):
        yield b"binary\x00"
        yield b"image"

    def close(self):
        self.closed = True


class Session:
    def __init__(self):
        self.calls = []
        self.response = Response()

    def request(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        return self.response


class TransportTests(unittest.TestCase):
    def test_proxy_configuration(self):
        with patch.dict(transport.os.environ, {}, clear=True):
            for proxies, expected in [({}, None), ({"https": "127.0.0.1:7890"}, "http://127.0.0.1:7890"),
                                      ({"http": "socks5h://127.0.0.1:7890"}, "socks5h://127.0.0.1:7890"),
                                      ({"all": "http://127.0.0.1:7890"}, "http://127.0.0.1:7890")]:
                with patch.object(transport, "getproxies", return_value=proxies):
                    self.assertEqual(transport.configured_proxy(), expected)
                    options = transport.session_options()
                    self.assertFalse(options["trust_env"])
                    self.assertEqual(options.get("proxy"), expected)
            with patch.object(transport, "getproxies", return_value={"https": "http://system.invalid:7890"}):
                with patch.dict(transport.os.environ, {"MAGPIE_GPTFREE_PROXY": "http://explicit.invalid:7890"}):
                    self.assertEqual(transport.configured_proxy(), "http://explicit.invalid:7890")
                for value in ["file:///private", "http://user:fixture@host:bad", "http://host:99999", "http://host\r\nprivate"]:
                    with patch.dict(transport.os.environ, {"MAGPIE_GPTFREE_PROXY": value}):
                        with self.assertRaisesRegex(ValueError, "^network-configuration$"):
                            transport.configured_proxy()

    def test_destinations(self):
        for url in ["https://chatgpt.com/", "https://files.oaiusercontent.com/image", "https://bucket.blob.core.windows.net/ref"]:
            self.assertTrue(transport.allowed_url(url))
        for url in ["http://chatgpt.com/", "https://chatgpt.com.evil.invalid/", "https://chatgpt.com:8443/", "https://user@chatgpt.com/", "https://127.0.0.1/", "https://chatgpt.com/#secret"]:
            self.assertFalse(transport.allowed_url(url))

    def test_binary_and_no_redirects(self):
        session = Session()
        value = transport.exchange(session, {"id": 1, "url": "https://chatgpt.com/backend-api/files", "method": "POST",
                                             "body": base64.b64encode(b"upload\x00").decode(), "headers": [["authorization", "Bearer private"]]})
        self.assertEqual(base64.b64decode(value["body"]), b"binary\x00image")
        self.assertFalse(session.calls[0][1]["allow_redirects"])
        self.assertEqual(session.calls[0][1]["data"], b"upload\x00")
        self.assertEqual(value["headers"], [["content-type", "image/png"], ["set-cookie", "session=private"]])
        self.assertTrue(session.response.closed)

    def test_credentials_never_leave_chatgpt(self):
        for header in ["authorization", "Cookie", "OAI-Device-Id", "chatgpt-account-id", "OpenAI-Sentinel-Chat-Requirements-Token"]:
            session = Session()
            with self.assertRaises(ValueError):
                transport.exchange(session, {"id": 1, "url": "https://files.oaiusercontent.com/image", "headers": [[header, "private"]]})
            self.assertFalse(session.calls)

    def test_bad_method_and_payload(self):
        for value in [{"method": "DELETE"}, {"body": "%%%"}, {"url": "https://foreign.invalid/"}]:
            session = Session()
            with self.assertRaises(ValueError):
                transport.exchange(session, {"id": 1, "url": "https://chatgpt.com/", **value})
            self.assertFalse(session.calls)

    def test_same_session_carries_each_step_and_closes_responses(self):
        session = Session()
        for endpoint in ["/", "/backend-api/me", "/backend-api/conversation/init"]:
            transport.exchange(session, {"id": len(session.calls), "url": "https://chatgpt.com" + endpoint})
        self.assertEqual(len(session.calls), 3)
        self.assertTrue(session.response.closed)


if __name__ == "__main__":
    unittest.main()

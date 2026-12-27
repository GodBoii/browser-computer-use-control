"""Run with python -m unittest discover -s tests after installing Chromium."""

import base64
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from browser_use_control import Browser


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"""<title>Test</title>
        <input aria-label="Title"><input type="password" value="secret-test">
        <input autocomplete="one-time-code" value="123456">
        <input type="checkbox" aria-label="Approved">
        <button>Duplicate</button><button>Duplicate</button>
        <a href="/next">Next</a>""")

    def log_message(self, *args):
        pass


class BrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(server.shutdown)
        cls.url = f"http://127.0.0.1:{server.server_port}/"
        cls.browser = Browser(
            allow_loopback=True, executable_path=os.getenv("BROWSER_TEST_EXECUTABLE")
        )
        cls.browser.__enter__()
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.b = self.browser
        self.assertEqual(
            self.b.call("navigate", {"url": self.url})["status"], "success"
        )

    def test_allowlist(self):
        schemas = Browser.tools()
        json.dumps(schemas)
        self.assertNotIn("close", [t["function"]["name"] for t in schemas])
        for name, args in [
            ("close", {}),
            ("get_current_view", {"include_screenshot": 1}),
            ("navigate", {"url": self.url, "extra": 1}),
            ("click", {"element_id": True}),
        ]:
            self.assertEqual(self.b.call(name, args)["outcome"], "not_executed")
        self.assertEqual(
            Browser().navigate(self.url)["error"], "Blocked network destination."
        )
        self.assertEqual(self.b.navigate("file:///test")["status"], "error")

    def test_view(self):
        view = self.b.get_current_view()
        self.assertNotIn("screenshot_base64", view)
        self.assertNotIn("secret-test", json.dumps(view))
        self.assertNotIn("123456", json.dumps(view))
        self.assertEqual(json.dumps(view).count("[redacted]"), 4)
        delta = self.b.get_current_view(since_view=view["view_id"])
        self.assertEqual(delta["changed_elements"], [])
        image = self.b.get_current_view(True)
        self.assertTrue(
            base64.b64decode(image["screenshot_base64"]).startswith(b"\x89PNG")
        )
        self.b.refresh_page()
        self.assertTrue(
            self.b.click_coordinates(2, 3, image["screenshot_token"])[
                "refresh_required"
            ]
        )
        self.assertTrue(
            self.b.click(view["interactive_elements"][0]["id"])["refresh_required"]
        )

    def test_workflow(self):
        target = {"role": "checkbox", "name": "Approved"}
        step = {
            "action": "click",
            "target": target,
            "property": "checked",
            "expected": True,
        }
        self.assertEqual(
            self.b.run_browser_steps([step, {}])["outcome"], "not_executed"
        )
        self.assertFalse(self.b.inspect_control(**target)["checked"])
        self.assertEqual(
            self.b.call("run_browser_steps", {"steps": [step]})["verification"],
            "passed",
        )
        self.assertEqual(
            self.b.click_control("button", "Duplicate")["outcome"], "not_executed"
        )

    def test_tab_isolation(self):
        self.assertEqual(self.b.open_new_tab(self.url)["status"], "success")
        self.assertEqual(
            self.b.fill_control("textbox", "Title", "child")["verification"], "passed"
        )
        self.b.switch_to_tab(0)
        self.assertNotIn("child", json.dumps(self.b.get_current_view()))
        self.b.close_tab(1)
        self.assertEqual(self.b.list_tabs()["count"], 1)

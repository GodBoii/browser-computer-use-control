"""Synchronous Chromium session for a single agent."""

import base64
import ipaddress
import json
import socket
from contextlib import ExitStack
from typing import Literal
from urllib.parse import urlsplit

from playwright.sync_api import (
    Error,
    Page,
    sync_playwright,
)
from playwright.sync_api import (
    TimeoutError as PlaywrightTimeoutError,
)

from .observations import (
    SENSITIVE_FIELDS,
    BrowserObservations,
    _capture_for_coordinates,
    _wait_for_view_ready,
    observe,
)
from .tools import AgentTools, tool
from .workflow import Workflow


def check_url(url, allow_loopback):
    parsed = urlsplit(url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or "\\" in url
    ):
        raise ValueError("Use an absolute HTTP(S) URL without credentials.")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        addresses = [
            ipaddress.ip_address(row[4][0])
            for row in socket.getaddrinfo(
                parsed.hostname, port, type=socket.SOCK_STREAM
            )
        ]
    except (OSError, UnicodeError) as error:
        raise ValueError("Could not resolve destination.") from error
    if not addresses or not all(
        (a.is_global and not a.is_multicast and port in (80, 443))
        or (allow_loopback and a.is_loopback)
        for a in addresses
    ):
        raise ValueError("Blocked network destination.")


class Browser(Workflow, AgentTools):
    """Use with Browser() as browser. Keep each session on its creating thread."""

    def __init__(
        self,
        *,
        headless: bool = True,
        executable_path: str | None = None,
        allow_loopback: bool = False,
    ):
        self._options = {"headless": headless, "executable_path": executable_path}
        self._loopback = allow_loopback is True
        self._stack = ExitStack()
        self._context = None

    def __enter__(self):
        if self._context is not None:
            raise RuntimeError("Browser already open.")
        with ExitStack() as stack:
            driver = stack.enter_context(sync_playwright())
            browser = driver.chromium.launch(**self._options)
            stack.callback(browser.close)
            context = browser.new_context(
                viewport={"width": 1440, "height": 900},
                service_workers="block",
                accept_downloads=False,
            )
            stack.callback(context.close)
            context.set_default_timeout(5000)
            context.route("**/*", self._route)
            self._active = context.new_page()
            self._observations = BrowserObservations()
            self._context = context
            self._stack = stack.pop_all()
        return self

    def _route(self, route):
        try:
            check_url(route.request.url, self._loopback)
        except ValueError:
            route.abort("blockedbyclient")
        else:
            route.continue_()

    def close(self):
        self._context = None
        self._stack.close()

    def __exit__(self, *exc):
        self.close()

    @property
    def _pages(self):
        if self._context is None:
            raise RuntimeError("Browser is closed.")
        return self._context.pages

    @property
    def _page(self) -> Page:
        pages = self._pages
        if self._active.is_closed():
            self._active = pages[-1] if pages else self._context.new_page()
        return self._active

    @tool
    def navigate(self, url: str) -> dict:
        """Open an absolute HTTP(S) URL in the active tab."""
        check_url(url, self._loopback)
        page = self._page
        page.goto(url, wait_until="domcontentloaded", timeout=30000)
        return {"status": "success", "title": page.title(), "url": page.url}

    @tool
    def get_current_view(
        self,
        include_screenshot: bool = False,
        detailed: bool = False,
        since_view: str = "",
    ) -> dict:
        """Read visible controls and IDs. Request bounds with detailed, a PNG with include_screenshot or changes from a previous view_id with since_view."""
        page = self._page
        _wait_for_view_ready(page)
        result = json.loads(
            self._observations.render(
                observe(page), detailed=detailed, since_view=since_view or None
            )
        )
        if include_screenshot:
            pixels, token = _capture_for_coordinates(page)
            result.update(
                screenshot_base64=base64.b64encode(pixels).decode("ascii"),
                screenshot_token=token,
            )
        return result

    @tool
    def inspect_control(
        self,
        role: str,
        name: str,
        frame_url: str = "",
        scope_role: str = "",
        scope_name: str = "",
    ) -> dict:
        """Read one exact accessible role/name, including open shadow roots and frames."""
        return self._semantic_control(
            role,
            name,
            frame_url,
            click=False,
            scope_role=scope_role,
            scope_name=scope_name,
        )

    @tool
    def fill_control(
        self,
        role: str,
        name: str,
        text: str,
        frame_url: str = "",
        scope_role: str = "",
        scope_name: str = "",
    ) -> dict:
        """Replace the contents of one live accessible control and verify the resulting value."""
        return self._semantic_control(
            role,
            name,
            frame_url,
            click=False,
            text=text,
            scope_role=scope_role,
            scope_name=scope_name,
        )

    @tool
    def click_control(
        self,
        role: str,
        name: str,
        frame_url: str = "",
        expect_popup: bool = False,
        scope_role: str = "",
        scope_name: str = "",
    ) -> dict:
        """Click one exact accessible role/name and reject ambiguous targets."""
        return self._semantic_control(
            role,
            name,
            frame_url,
            click=True,
            expect_popup=expect_popup,
            scope_role=scope_role,
            scope_name=scope_name,
        )

    def _semantic_control(
        self,
        role: str,
        name: str,
        frame_url: str,
        *,
        click: bool,
        text: str | None = None,
        expect_popup: bool = False,
        scope_role: str = "",
        scope_name: str = "",
    ) -> dict:
        dispatched = False
        try:
            if not role or not name.strip():
                raise ValueError(
                    "An accessible role and nonempty exact name are required."
                )
            page = self._page
            matches = []
            inspecting = not click and text is None
            for frame in page.frames:
                if frame_url and frame.url != frame_url:
                    continue
                parent = frame
                if scope_role or scope_name:
                    if not scope_role or not scope_name:
                        raise ValueError("Specify both scope role and scope name.")
                    parent = frame.get_by_role(scope_role, name=scope_name, exact=True)
                locator = parent.get_by_role(role, name=name, exact=True)
                if inspecting:
                    # Read uniqueness and state from the same DOM snapshot. Keep
                    # scanning other frames to reject cross-frame duplicates.
                    result = locator.evaluate_all(
                        """(elements, sensitive) => {
                        if (elements.length !== 1) return {count: elements.length};
                        const [el] = elements;
                        return {count: 1, state: {
                            text: el.matches(sensitive) ? '[redacted]' : (el.innerText || '').slice(0, 500),
                            checked: el.matches('input[type=checkbox], input[type=radio]') ?
                                el.checked : el.getAttribute('aria-checked'),
                            disabled: el.matches(':disabled, [aria-disabled=true]')
                        }};
                    }""",
                        SENSITIVE_FIELDS,
                    )
                    count = result["count"]
                else:
                    count = locator.count()
                if count > 1 or (count and matches):
                    raise ValueError("Ambiguous accessible control.")
                if count:
                    matches.append(result["state"] if inspecting else locator)
            if not matches:
                raise ValueError("Accessible control was not found.")
            target = matches[0]
            if inspecting:
                return {"status": "success", "role": role, "name": name, **target}
            if text is not None:
                if len(text) > 100000:
                    raise ValueError("Invalid replacement text.")
                dispatched = True
                target.fill(text, timeout=5000)
                verified = target.evaluate(
                    "(el, expected) => (el.value ?? el.innerText) === expected",
                    text,
                    timeout=5000,
                )
                return {
                    "status": "success",
                    "outcome": "input_dispatched",
                    "verification": "passed" if verified else "unconfirmed",
                }
            if click:
                dispatched = True
                if expect_popup:
                    sent = False
                    try:
                        with page.expect_popup(timeout=5000) as opened:
                            target.click(timeout=5000)
                            sent = True
                        popup = opened.value
                        return {
                            "status": "success",
                            "outcome": "input_dispatched",
                            "verification": "passed",
                            "popup_url": popup.url,
                        }
                    except PlaywrightTimeoutError:
                        if not sent:
                            raise
                        return {
                            "status": "success",
                            "outcome": "input_dispatched",
                            "verification": "unconfirmed",
                        }
                target.click(timeout=5000)
                return {
                    "status": "success",
                    "outcome": "input_dispatched",
                    "verification": "unconfirmed",
                }
        except (Error, ValueError) as error:
            return {
                "status": "error",
                "error": str(error)
                if isinstance(error, ValueError)
                else type(error).__name__,
                "outcome": "unknown" if dispatched else "not_executed",
            }

    @tool
    def read_page_text(
        self, frame_url: str = "", max_chars: int = 4000, query: str = ""
    ) -> dict:
        """Read rendered text. Supply a case-sensitive literal query for a short excerpt around the first match per frame."""
        if type(max_chars) is not int or not 1 <= max_chars <= 16000:
            return {"status": "error", "error": "Invalid text limit."}
        if (
            not isinstance(query, str)
            or len(query.encode("utf-16-le", errors="surrogatepass")) // 2 > max_chars
        ):
            return {
                "status": "error",
                "error": "Query exceeds text budget or is not a string.",
            }
        page = self._page
        remaining = max_chars
        frames = []
        for frame in page.frames:
            if frame_url and frame.url != frame_url:
                continue
            content = frame.evaluate(
                """([max, query]) => {
                const text = document.body?.innerText?.trim() || '';
                const index = text.indexOf(query);
                if (index < 0 || query.length > max) return null;
                const start = Math.max(0, index - Math.min(120, Math.floor((max - query.length) / 2)));
                const end = query ? Math.min(start + max, index + query.length + 240) : max;
                return {text: text.slice(start, end), truncated: start > 0 || text.length > end};
            }""",
                [remaining, query],
            )
            if content is None:
                continue
            frames.append({"url": frame.url, **content})
            remaining -= (
                len(content["text"].encode("utf-16-le", errors="surrogatepass")) // 2
            )
            if remaining <= 0:
                break
        result = {"status": "success", "frames": frames}
        if query:
            result["query_applied"] = True
        return result

    def _element(self, element_id):
        if not 0 < element_id < 2**53:
            raise ValueError("Invalid element ID.")
        locator = self._page.locator(f'[data-aios-id="{element_id}"]')
        if not locator.evaluate_all(
            "([el,...rest], id) => !!el && !rest.length && document.__aiosElementIds?.get(el) === String(id)",
            element_id,
        ):
            return None
        return locator

    @tool
    def click(self, element_id: int) -> dict:
        """Click a visible ID from the current document."""
        target = self._element(element_id)
        if target is None:
            return self._stale()
        target.click()
        return {
            "status": "success",
            "outcome": "input_dispatched",
            "verification": "unconfirmed",
        }

    @tool
    def type_text(
        self, element_id: int, text: str, clear_existing: bool = True
    ) -> dict:
        """Replace or append text in an observed field."""
        target = self._element(element_id)
        if target is None:
            return self._stale()
        if len(text) > 100000:
            raise ValueError("Text too long.")
        if not clear_existing:
            text = target.evaluate("el=>el.value ?? el.innerText") + text
        target.fill(text)
        verified = target.evaluate(
            "(el,value)=>(el.value ?? el.innerText)===value", text
        )
        return {
            "status": "success",
            "verification": "passed" if verified else "unconfirmed",
        }

    @staticmethod
    def _stale():
        return {
            "status": "error",
            "outcome": "not_executed",
            "refresh_required": True,
            "error": "Target changed. Read a fresh view.",
        }

    @tool
    def list_tabs(self) -> dict:
        """List open tabs with zero-based indices."""
        tabs = [
            {"index": i, "title": p.title(), "url": p.url, "active": p is self._active}
            for i, p in enumerate(self._pages)
        ]
        return {"status": "success", "tabs": tabs, "count": len(tabs)}

    def _tab(self, index):
        pages = self._pages
        if not 0 <= index < len(pages):
            raise ValueError("Invalid tab index.")
        return pages[index]

    @tool
    def switch_to_tab(self, tab_index: int) -> dict:
        """Activate a tab by index from list_tabs."""
        page = self._tab(tab_index)
        page.bring_to_front()
        self._active = page
        return {"status": "success", "url": page.url}

    @tool
    def close_tab(self, tab_index: int) -> dict:
        """Close one tab by index."""
        self._tab(tab_index).close()
        return {"status": "success"}

    @tool
    def open_new_tab(self, url: str) -> dict:
        """Open an absolute HTTP(S) URL in a new active tab."""
        check_url(url, self._loopback)
        if self._context is None:
            raise RuntimeError("Browser is closed.")
        self._active = self._context.new_page()
        return self.navigate(url)

    @tool
    def wait_for_element(
        self,
        selector: str,
        timeout: int = 10,
        state: Literal["attached", "visible", "hidden"] = "visible",
    ) -> dict:
        """Wait up to 1–30 seconds for a selector state."""
        if not 1 <= timeout <= 30:
            raise ValueError("Expected timeout in 1–30 seconds.")
        self._page.locator(selector).first.wait_for(timeout=timeout * 1000, state=state)
        return {"status": "success"}

    @tool
    def press_key(self, key: str) -> dict:
        """Press a browser key or chord such as Enter or Control+A."""
        self._page.keyboard.press(key)
        return {"status": "success"}

    @tool
    def scroll(self, direction: Literal["up", "down"]) -> dict:
        """Scroll by most of a viewport."""
        self._page.evaluate(
            "sign=>scrollBy({top:sign*innerHeight*0.8,behavior:'instant'})",
            1 if direction == "down" else -1,
        )
        return {"status": "success"}

    @tool
    def go_back(self) -> dict:
        """Go back in the active tab."""
        self._page.go_back(wait_until="domcontentloaded")
        return {"status": "success", "url": self._page.url}

    @tool
    def go_forward(self) -> dict:
        """Go forward in the active tab."""
        self._page.go_forward(wait_until="domcontentloaded")
        return {"status": "success", "url": self._page.url}

    @tool
    def refresh_page(self) -> dict:
        """Reload the active page."""
        self._page.reload(wait_until="domcontentloaded")
        return {"status": "success", "url": self._page.url}

    def _matches(self, page, token, *points):
        size = page.viewport_size
        return (
            bool(token)
            and all(
                0 <= x < size["width"] and 0 <= y < size["height"] for x, y in points
            )
            and _capture_for_coordinates(page)[1] == token
        )

    @tool
    def click_coordinates(self, x: int, y: int, screenshot_token: str) -> dict:
        """Click viewport pixels only if the screenshot still matches."""
        page = self._page
        if not self._matches(page, screenshot_token, (x, y)):
            return self._stale()
        page.mouse.click(x, y)
        return {
            "status": "success",
            "outcome": "input_dispatched",
            "verification": "unconfirmed",
        }

    @tool
    def drag_coordinates(
        self, x: int, y: int, end_x: int, end_y: int, screenshot_token: str
    ) -> dict:
        """Drag between viewport pixels using a fresh screenshot token."""
        page = self._page
        if not self._matches(page, screenshot_token, (x, y), (end_x, end_y)):
            return self._stale()
        page.mouse.move(x, y)
        page.mouse.down()
        try:
            page.mouse.move(end_x, end_y, steps=16)
            page.mouse.move(end_x, end_y)
        finally:
            page.mouse.up()
        return {
            "status": "success",
            "outcome": "input_dispatched",
            "verification": "unconfirmed",
        }

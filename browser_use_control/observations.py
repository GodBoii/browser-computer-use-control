"""Shape model-facing browser replies while preserving the underlying full observation."""

import hashlib
import json
import logging
import uuid
from itertools import count
from threading import Lock

from playwright.sync_api import Error, Page

logger = logging.getLogger(__name__)


def encode_result(value) -> str:
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    # Browser truncation can split a UTF-16 surrogate pair at the character limit.
    return text.encode("utf-8", errors="backslashreplace").decode("utf-8")


def compact_control(element: dict) -> dict:
    control = {}
    for key, value in element.items():
        if key in {"bounds", "isFocused"} or value is None or value == "":
            continue
        if key in {"isEditable", "isContentEditable"} and value is False:
            continue
        control[key] = value
    return control


class BrowserObservations:
    """One baseline per toolkit instance. Deltas identify the exact view they extend."""

    def __init__(self):
        self._lock = Lock()
        self._baseline = None

    def render(
        self, result: dict, *, detailed=False, after_action=False, since_view=None
    ) -> str:
        reply = dict(result)
        document = reply.pop("_observation_document", None)
        elements = reply.get("interactive_elements")
        if (
            reply.get("status") == "error"
            or reply.get("refresh_required")
            or reply.get("paused")
        ):
            with self._lock:
                self._baseline = None
        if reply.get("status") != "success" or not isinstance(elements, list):
            return encode_result(reply)
        if detailed:
            with self._lock:
                self._baseline = None
            return encode_result(reply)

        controls = [compact_control(element) for element in elements]
        reply["interactive_elements"] = controls
        focus = reply.pop("focused_element", None)
        reply["focused_id"] = focus.get("id") if focus else None
        reply.pop("editable_elements", None)
        if not document:
            return encode_result(
                reply
            )  # Older desktop clients have no document identity.

        # Store digests rather than page text, field values or screenshots.
        fingerprints = {
            e["id"]: hashlib.sha256(encode_result(e).encode()).hexdigest()
            for e in controls
        }
        context = (document, reply.get("url"))
        view_id = hashlib.sha256(
            encode_result(
                [context, list(fingerprints.items()), reply["focused_id"]]
            ).encode()
        ).hexdigest()[:20]
        reply["view_id"] = view_id
        full = encode_result(reply)
        with self._lock:
            previous = self._baseline
            self._baseline = context, view_id, fingerprints
        if not previous or previous[0] != context or not (after_action or since_view):
            return full
        _, base, old = previous
        if since_view is not None and since_view != base:
            return full

        delta = dict(reply)
        del delta["interactive_elements"]
        delta["base_view_id"] = base
        delta["changed_elements"] = [
            e for e in controls if old.get(e["id"]) != fingerprints[e["id"]]
        ]
        delta["removed_ids"] = [key for key in old if key not in fingerprints]
        # Insertion or reorder may change the order observed by the agent.
        natural_order = [key for key in old if key in fingerprints] + [
            key for key in fingerprints if key not in old
        ]
        if natural_order != list(fingerprints):
            delta["element_order"] = list(fingerprints)
        encoded = encode_result(delta)
        return encoded if len(encoded) < len(full) else full


SENSITIVE_FIELDS = (
    'input[type="password"], [autocomplete~="one-time-code" i], '
    '[autocomplete~="current-password" i], [autocomplete~="new-password" i], '
    'input[name*="password" i], input[name*="passcode" i], input[name*="otp" i], input[name*="verification" i]'
)

_observation_sequence = count(1)


def _wait_for_view_ready(page: Page) -> None:
    """Wait for a parsed document and stable viewport, never network silence."""
    token = uuid.uuid4().hex
    try:
        polling = 40 if page.evaluate("document.hidden") else "raf"
        handle = page.wait_for_function(
            """token => {
                if (document.readyState === 'loading' || !document.body) return false;
                const signature = [location.href, scrollX, scrollY, innerWidth, innerHeight,
                    document.body.getBoundingClientRect().height].join('|');
                const states = window.__aiosViewReadiness ??= {};
                const previous = states[token];
                states[token] = signature;
                return previous === signature;
            }""",
            arg=token,
            polling=polling,
            timeout=2000,
        )
        handle.dispose()
    finally:
        try:
            page.evaluate(
                "token => { delete window.__aiosViewReadiness?.[token]; }", token
            )
        except Error as error:
            logger.debug("Browser readiness cleanup failed: %s", type(error).__name__)


def _capture_for_coordinates(page: Page):
    geometry = """seed => {
        document.__aiosDocumentToken ??= seed;
        return JSON.stringify([document.__aiosDocumentToken, location.href, scrollX, scrollY,
            innerWidth, innerHeight, devicePixelRatio, visualViewport?.scale]);
    }"""
    seed = uuid.uuid4().hex
    before = page.evaluate(geometry, seed)
    pixels = page.screenshot(
        full_page=False,
        type="png",
        timeout=5000,
        mask=[frame.locator(SENSITIVE_FIELDS) for frame in page.frames],
    )
    after = page.evaluate(geometry, seed)
    digest = (
        hashlib.sha256(after.encode() + pixels).hexdigest() if before == after else None
    )
    return pixels, digest


def observe(page: Page):
    # Comprehensive element detection (matches client-side browser-handler.js)
    observation = page.evaluate(
        """({ sensitiveFields, sequence }) => {
        const selectors = [
            'a[href]', 'button', 'input', 'textarea', 'select',
            '[role="button"]', '[role="link"]', '[role="textbox"]',
            '[role="searchbox"]', '[role="combobox"]', '[role="menuitem"]',
            '[role="tab"]', '[role="option"]', '[role="switch"]',
            '[role="checkbox"]', '[role="radio"]',
            '[contenteditable="true"]', '[contenteditable=""]',
            '[tabindex]:not([tabindex="-1"])',
            '[onclick]', '[data-action]', 'summary', 'label[for]'
        ];

        const elements = document.querySelectorAll(selectors.join(', '));
        const visibleElements = [];
        const ids = document.__aiosElementIds ??= new WeakMap();
        const base = sequence * 1048576;
        if (!Number.isSafeInteger(base + elements.length) || elements.length >= 1048576) {
            throw new Error('Browser observation exceeds element ID capacity');
        }
        let nextId = base;

        elements.forEach((el) => {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0 || rect.bottom < 0 || rect.right < 0 ||
                rect.top > window.innerHeight || rect.left > window.innerWidth) return;
            const style = window.getComputedStyle(el);
            const isVisible = (
                style.visibility !== 'hidden' && style.display !== 'none' &&
                (style.opacity !== '0' || el.matches('input[type=checkbox], input[type=radio]'))
            );

            if (isVisible) {
                let elementId = ids.get(el);
                if (!elementId) {
                    elementId = String(++nextId);
                    ids.set(el, elementId);
                    el.setAttribute('data-aios-id', elementId);
                }

                const tag = el.tagName.toLowerCase();
                const type = el.getAttribute('type') || '';
                const role = el.getAttribute('role') || '';
                const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean);
                const label = (labelledBy.map(id => document.getElementById(id)?.textContent || '').join(' ').trim() ||
                    Array.from(el.labels || [], node => node.innerText).join(' ').trim()).slice(0, 100);
                const isEditable = el.isContentEditable || tag === 'textarea' || 
                    (tag === 'input' && !['checkbox','radio','submit','button','file','hidden','image','reset'].includes(type));

                visibleElements.push({
                    id: Number(elementId),
                    tag: tag,
                    type: type,
                    checked: el.matches('input[type=checkbox], input[type=radio]') ? el.checked : undefined,
                    role: role,
                    label,
                    disabled: el.matches(':disabled, [aria-disabled=true]') || undefined,
                    readOnly: el.readOnly || el.getAttribute('aria-readonly') === 'true' || undefined,
                    text: el.matches(sensitiveFields) ? '[redacted]' : (el.innerText || '').trim().substring(0, 100),
                    value: el.matches(sensitiveFields) ? '[redacted]' : (el.value || '').substring(0, 100),
                    placeholder: el.getAttribute('placeholder') || '',
                    ariaLabel: el.getAttribute('aria-label') || '',
                    title: el.getAttribute('title') || '',
                    name: el.getAttribute('name') || '',
                    isEditable: isEditable,
                    isFocused: document.activeElement === el,
                    isContentEditable: el.isContentEditable,
                    bounds: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
                });
            }
        });
        document.__aiosObservationDocument ??= sequence;
        return {elements: visibleElements, document: document.__aiosObservationDocument};
    }""",
        {"sensitiveFields": SENSITIVE_FIELDS, "sequence": next(_observation_sequence)},
    )
    interactive_elements = observation["elements"]
    return {
        "status": "success",
        "url": page.url,
        "title": page.title(),
        "_observation_document": observation["document"],
        "interactive_elements": interactive_elements,
        "element_count": len(interactive_elements),
        "focused_element": next(
            (e for e in interactive_elements if e.get("isFocused")), None
        ),
    }

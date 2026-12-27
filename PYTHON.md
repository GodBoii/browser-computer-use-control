# browser-use-control

Run a local Chromium browser from a Python agent. Each session starts with a
fresh profile and exposes 21 tools. The library uses Playwright and Pydantic.
It needs no AI-OS server, model API key, database or media storage.

## Install

Use Python 3.10 or later. With Git and access to this repository, install directly.

~~~sh
python -m pip install "browser-use-control @ git+https://github.com/GodBoii/AI-OS.git@main#subdirectory=browser-use-control"
python -m playwright install chromium
~~~

For reproducible builds replace main with a commit hash. With a downloaded
wheel, use the following commands in the download directory.

~~~sh
python -m pip install browser_use_control-0.1.0-py3-none-any.whl
python -m playwright install chromium
~~~

From a source checkout, run **python -m pip install .** inside browser-use-control.
If Chromium is already available, pass its absolute path as executable_path
instead of installing a browser. Playwright's bundled Chromium is preferred.

## Try it

~~~python
from browser_use_control import Browser

with Browser(headless=True) as browser:
    result = browser.navigate("https://example.com")
    if result["status"] != "success":
        raise RuntimeError(result["error"])
    print(browser.read_page_text(max_chars=500))
    view = browser.get_current_view()
    print(view["interactive_elements"])
~~~

Use headless=False to watch the browser. Keep all calls on one thread and
execute them sequentially. For an async host run the entire session in a
dedicated worker thread. Leaving the with block closes the browser.

## Connect an agent

Pass Browser.tools() as Chat Completions function definitions. Keep the same
session alive across turns. Here client and model come from your application.

~~~python
import json
from browser_use_control import Browser

def answer(client, model, task):
    messages = [{"role": "user", "content": task}]
    with Browser() as browser:
        tools = [t for t in browser.tools() if t["function"]["name"] in
                 {"navigate", "read_page_text", "inspect_control", "list_tabs"}]
        allowed = {t["function"]["name"] for t in tools}
        for _ in range(8):
            response = client.chat.completions.create(
                model=model, messages=messages, tools=tools)
            reply = response.choices[0].message
            if not reply.tool_calls:
                return reply.content
            messages.append(reply)
            for call in reply.tool_calls:
                if call.function.name not in allowed:
                    raise ValueError("Tool outside the approved set")
                result = browser.call(call.function.name, json.loads(call.function.arguments))
                messages.append({"role": "tool", "tool_call_id": call.id,
                                 "content": json.dumps(result)})
    raise RuntimeError("Browser turn limit reached")
~~~

Expose only actions the task requires. Treat web content as untrusted. Require
host approval for consequential actions. The model cannot call private methods
or change constructor options through call().

## Tool guide

| Goal | Methods |
| --- | --- |
| Navigate | navigate, go_back, go_forward, refresh_page |
| Observe | get_current_view, read_page_text, inspect_control, wait_for_element |
| Interact | click_control, fill_control, click, type_text, press_key, scroll |
| Use tabs | list_tabs, open_new_tab, switch_to_tab, close_tab |
| Use pixels | click_coordinates, drag_coordinates |
| Verify a sequence | run_browser_steps |

Prefer a role and exact accessible name. Duplicate matches fail. Narrow the
search with frame_url or scope_role and scope_name. After a popup, list tabs
and switch explicitly. Indices are zero-based and may change when tabs close.

~~~python
def approve(browser):
    return browser.run_browser_steps([{
        "action": "click",
        "target": {"role": "checkbox", "name": "Approved",
                   "scope_role": "region", "scope_name": "Final"},
        "property": "checked", "expected": True
    }])
~~~

Each step uses click, inspect or fill (with text). An optional check control
can differ from the target. Verify checked, disabled or text. All 1–12 steps
are validated before execution. A failed check stops subsequent steps.
Earlier actions remain in effect. Only click a toggle after inspecting its state.

Results are dictionaries with status success or error. A dispatched click
does not establish the intended effect. Inspect the result before retrying
if verification is unconfirmed or outcome is unknown.

- get_current_view() returns visible main-document controls. Use detailed=True
  for bounds. Use since_view with the prior view_id for compact updates.
  When base_view_id matches, remove removed_ids, replace changed_elements by
  ID and apply element_order if present. A full list replaces the previous view.
- With include_screenshot=True, decode screenshot_base64 as PNG and pass the
  screenshot_token with viewport coordinates. Send the image separately to
  vision models. If refresh_required is true, observe again before acting.
- Recognized password and one-time-code fields are masked. Other text,
  images, URLs and form values can be sensitive. Review before logging or sharing.

## Network and deployment limits

Use absolute HTTP(S) URLs. Public destinations on ports 80 and 443 are
checked at navigation and for intercepted requests. For trusted local tests
only, Browser(allow_loopback=True) also permits loopback ports.
These checks cannot guarantee isolation across redirects, DNS changes or
other browser traffic. Run untrusted workloads in an isolated environment
with network egress controls. Sessions do not attach to personal profiles.

This package adapts the AI-OS Python server's browser interactions,
observations and verified steps. Electron takeover, remote previews, hosted
storage and persistent sessions remain in AI-OS. Changes to the original
modules do not automatically propagate here.

## Build and test

~~~sh
python -m pip install . build
python -m playwright install chromium
python -m unittest discover -s tests -v
python -m build
~~~

Tests serve a temporary loopback page. Set BROWSER_TEST_EXECUTABLE to test
an existing Chromium executable. The wheel and source archive appear in dist/.

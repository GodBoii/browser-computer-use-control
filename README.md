# browser-use-control

[npm package](https://www.npmjs.com/package/browser-use-control) · [GitHub releases](https://github.com/GodBoii/browser-computer-use-control/releases)

JavaScript library for browser and computer use, extracted from the AI-OS desktop client. An agent controls
a local Chromium process through Puppeteer. The optional renderer shows the
live pointer, screenshots and a replay of up to 100 steps per reply.

The controller runs in Node.js or Electron's main process. Only the preview
module and stylesheet run in the web page. Native desktop control is optional
and Windows-only. The controller runs locally without an AI-OS backend.

## Install

Use Node.js 22.13+ and an installed Chrome, Chromium, Edge or Brave browser.
Use Chrome 149+ for domain filtering. CI runs Node.js 24 on Windows.

This README follows `main`. To use the features documented here, install from GitHub.

~~~sh
npm install git+https://github.com/GodBoii/browser-computer-use-control.git#main
~~~

For the latest published version, check [browser-use-control on npm](https://www.npmjs.com/package/browser-use-control)
and install it with the commands below. The npm release may lag behind `main`.

~~~sh
npm view browser-use-control@latest version
npm install browser-use-control
~~~

For version-specific instructions, open the usage guide in the
[matching GitHub release](https://github.com/GodBoii/browser-computer-use-control/releases).

See the [release guide](https://github.com/GodBoii/browser-computer-use-control/blob/main/PUBLISHING.md) and the
[MIT license](https://github.com/GodBoii/browser-computer-use-control/blob/main/LICENSE).

## First session

Save as demo.cjs in the consuming project and run **node demo.cjs**.

~~~js
const { createBrowser } = require('browser-use-control');

async function main() {
  const browser = createBrowser({ settings: { visibility: 'visible' } });
  try {
    const start = await browser.start();
    if (start.status !== 'connected') throw new Error(start.error);
    const view = await browser.call('navigate', { url: 'https://example.com' });
    if (view.status !== 'success') throw new Error(view.error);
    console.log(view.title, view.interactive_elements);
    console.log(await browser.call('read_page_text', { max_chars: 500 }));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
~~~

Omit settings for headless operation. Use executablePath to supply a specific
Chromium binary. The browser launches with a private debugging pipe and a
temporary profile. close() shuts it down and removes the temporary directory.
For persistent logins pass an absolute profileDir dedicated to one trusted
user. Never share that directory between concurrent instances.

## Connect your agent

~~~js
const { createBrowser, tools } = require('browser-use-control');

const allowed = new Set(['status', 'navigate', 'get_view', 'read_page_text']);
const definitions = tools().filter(tool => allowed.has(tool.function.name));
const browser = createBrowser({
  authorize: command => allowed.has(command.action),
  settings: { blockedDomains: ['example.org'], typingSpeed: 'fast' }
});

// Supply definitions to your model. After await browser.start(), dispatch
// each returned function call using its own stable ID.
async function execute(call) {
  const args = JSON.parse(call.function.arguments);
  const result = await browser.call(call.function.name, args, { requestId: call.id });
  const { screenshot_base64, ...state } = result;
  return { state, jpeg: screenshot_base64 };
}
~~~

Keep one session per agent task and call close() in a finally block. Return
state as the tool result. If needed, send jpeg as a separate image input.
Do not send base64 as text. The host authorizer runs before dispatch and
must return true to permit an action when provided. By default all 36 browser tools
are enabled. Restrict them to what the task requires.

| Purpose | Actions |
| --- | --- |
| Launch and observe | status, get_view, read_page_text, inspect_control, wait_for_element, wait_for |
| Navigation | navigate, go_back, go_forward, refresh, scroll |
| Tabs | list_tabs, open_new_tab, switch_to_tab, close_tab |
| Accessible controls | click_control, fill_control |
| Page structure | list_frames, extract_data, audit_accessibility, set_viewport |
| Documents and files | upload_file, read_pdf, list_downloads, cancel_download |
| Element IDs | click, type, hover, focus_element, select_option, extract_text, extract_table |
| Other input | click_by_text, press_key, click_coordinates, drag_coordinates |

Use tools() for exact argument schemas. For example, call
**browser.call('fill_control', { role: 'textbox', name: 'Title', text: 'Notes' })**.
Scope duplicate names with scope_role and scope_name or specify frame_url.
Set expect_popup on click_control, then list and explicitly switch tabs.

- get_view returns IDs, bounds and a masked JPEG. Set include_screenshot to
  false for a text-only observation. Pixel actions require screenshot_token.
- Commands are serialized. Selector waits bind to the source tab before
  releasing the queue. Recent mutating request IDs are deduplicated.
- Check status and verification. On refresh_required, get a fresh view.
  When the outcome is unknown, inspect before repeating an action.
- runtime() reads state without launching. pause() invalidates queued
  commands. takeControl() pauses and reveals an existing window. Headless
  sessions require restartVisible(), which closes tabs and loses unsaved
  page state. Call resume() and read get_view before further input.
- settings.visibility supports headless, visible and background. Windows
  background mode requires the optional node-window-manager peer compatible
  with the host runtime. typingSpeed accepts instant, fast or slow.
  idleCloseMinutes defaults to 15. Set zero to disable idle shutdown.

## Waiting and verification

Use `wait_for` to observe the current tab while other commands run. Add
`expect` to a supported action to check its result before the next queued
command runs. Both accept the same main-document conditions.

~~~js
await browser.call('wait_for', { condition: { state: 'ready', timeout: 5 } });
const saved = await browser.call('click_control', {
  role: 'button', name: 'Save',
  expect: { state: 'visible', selector: '#saved', timeout: 3 }
});
if (saved.verification !== 'passed') {
  console.log(saved.status, saved.outcome, saved.error);
}
~~~

| State | What must be true |
| --- | --- |
| ready | Document loading completed and no element has aria-busy="true" |
| text | Rendered body text contains the supplied `text` (case-sensitive) |
| url | The current URL equals the supplied absolute HTTP(S) `url` after normalization |
| visible, hidden | The supplied CSS `selector` matches a visible element, or is hidden or absent for hidden |

Timeouts are seconds from 0.01 to 60, default 10. Pause and close cancel waits.
Choose a condition specific to the outcome. An already true condition passes
immediately. A timeout after dispatch returns an error with unconfirmed
verification and details in `check`. Inspect the page before repeating input.
Use `expect_popup` separately for popups. Checks run on the source tab.

Missing accessible controls get two more lookups after 150 and 350 ms on
the same tab and URL. A successful retry reports `recovered: true`. Ambiguous
matches fail immediately. Recovery never repeats a dispatched action.
Option selection checks the value exists first and verifies the resulting selection.

## JavaScript dialogs

During automation, alerts, confirmations and prompts are dismissed by default.
Supply a host `onDialog({ type, message, url, signal })` callback to return
`{ accept: true }` or, for prompts, `{ accept: true, promptText: '...' }`.
The callback may be asynchronous. Exceptions, timeout after ten seconds, and
pause cause dismissal. Before-unload dialogs are dismissed automatically.
Treat messages as untrusted. The URL describes the tab and may differ from
the frame that opened the dialog. Keep decisions in the host and avoid
awaiting commands on the blocked tab from inside this callback.

## Session policies

Choose one of `settings.allowedDomains` and `settings.blockedDomains`. The
allowlist accepts a nonempty array of DNS names or IPv4 addresses, includes
subdomains, and permits browser startup pages. Pass it for every new session.
The blocklist persists with the profile. To replace an existing blocklist,
set `blockedDomains: []` when configuring the allowlist.

~~~js
const session = createBrowser({
  settings: { allowedDomains: ['example.com'] },
  actions: ['status', 'navigate', 'get_view', 'read_page_text'],
  limits: { maxActions: 60, maxDurationMs: 120000 },
  maskSelectors: ['.customer-email'],
  authorize: async ({ action, sourceUrl, signal }) => {
    if (signal.aborted) return false;
    return action === 'status' || action === 'navigate' ||
      new URL(sourceUrl).origin === 'https://example.com';
  }
});
~~~

Use `session.tools()` for the filtered list. `readOnly: true` also removes
navigation and plugins. Budgets apply at call admission, including status and
failed attempts. Pause and close abort pending approvals. Custom masks apply
to agent screenshots, including open shadow roots. Page text, DOM results,
local previews and native screenshots can still contain sensitive data.

## Data and file handling

Map opaque IDs to trusted absolute paths with `uploads` and `documents` in
createBrowser options. Each file must be a regular file up to 64 MiB.
Keep these maps separate and approve uploads for the intended origin only.
Downloads default to denied. Set `downloadDir` to a dedicated absolute path
to allow downloads for that entire session. Chrome stores files by GUID.
Use `onDownload` for progress and treat suggested filenames as untrusted.

~~~js
await browser.call('upload_file', { file_id: 'invoice', selector: '#upload' });
await browser.call('read_pdf', { file_id: 'report', page: 1, pages: 5, query: 'Total' });
const { downloads } = await browser.call('list_downloads');
const { frames } = await browser.call('list_frames');
const { collect, exportRows, exportExcel } = require('browser-use-control');
const rows = await collect(browser, {
  frame_index: 0, rows: 'article',
  fields: {
    title: { selector: 'h2' },
    price: { selector: '.price', type: 'number' },
    link: { selector: 'a', attribute: 'href' }
  }
}, { pages: 3, next: { role: 'button', name: 'Next' } });
const csv = exportRows(rows, 'csv');
const workbook = await exportExcel(rows);
~~~

Extraction follows open shadow roots. Use a fresh frame index after navigation.
Each query returns at most 500 rows. Check `truncated` on direct extract_data
results. Collection removes duplicate rows, adds `_source`, and stops on a
page without new rows. Use `scroll: true` instead of next for incremental
scrolling. Supply a wait callback for slow lists. JSON and Markdown are also
available. PDF extraction reads embedded text. The accessibility audit checks
basic labels and image alternatives and does not certify compliance.

## Workflows and CLI

Run `node lib/cli.js` from the repository or use the installed `buc` binary.

~~~sh
buc tools
buc inspect https://example.com
buc record https://example.com demo.json
buc plan demo.json variables.json
buc run demo.json variables.json
buc export demo.json > replay.cjs
buc trace events.json
buc mcp
~~~

Record in an idle visible browser with `browser.pause()` followed by
`const stop = await browser.demonstrate('Example')`. After the demonstration,
call `await stop()`, resume and get a fresh view. This captures labeled
buttons, links and changes to common text fields in the main tab. Blur a
field before stopping. Field contents become variables such as `${input0}`.
Use a variables file like `{"input0":"London"}`. Review every step and URL.
Page labels are untrusted and can contain private information. The CLI
adds the starting URL and asks before replaying recorded steps. Add an
expect condition for unattended verification.

~~~js
const { runWorkflow } = require('browser-use-control');
const task = { version: 1, name: 'Filter', steps: [
  { action: 'fill_control', args: { role: 'textbox', name: 'City', text: '${city}' } },
  { action: 'click_control', approval: true, when: { variable: 'apply', equals: true },
    args: { role: 'button', name: 'Apply', expect: { state: 'visible', selector: '#results' } } }
] };
const result = await runWorkflow(browser, task, {
  variables: { city: 'London', apply: true },
  approve: async step => askUser(step),
  onCheckpoint: async state => vault.save('progress', state)
});
~~~

Supply your own askUser and vault. Steps support repeat counts up to 100
and a zero-based iteration variable. A plan is limited to 1,000 actions.
`planWorkflow` expands without dispatch. `composeWorkflow` combines steps.
`recordWorkflow` records explicit SDK calls. Recorded pixel tokens and
element IDs expire, so use semantic targets. A checkpoint with uncertain
outcome requires manual inspection. Pass a separate computer controller
for native steps and an explicit verify callback for unconfirmed input.

## Monitoring and local vision

- `act` tries alternate accessible names only after an unambiguous missing
  result. `fillForm` stops on the first unverified field and never submits.
- `observeChanges(browser)` returns a reader for incremental controls.
  `vision.visualMap` numbers controls. `vision.region` crops and zooms.
  `vision.ocr` runs English OCR locally. `locateText` returns matching
  boxes. `assertVisual` compares an expected image with the current page.
- `browser.subscribe` receives start and finish events. `browser.trace()`
  retains the last 500 completed actions without arguments or images.
  Avoid sensitive request IDs. `summarizeTrace` reports timing and failures.
- `createPool({ concurrency: 2 })` schedules isolated sessions with priority
  and cooperative cancellation. Use `pool.submit(async (browser, signal) => ...)`
  or `pool.parallel(tasks)`. Await pool.close() during shutdown.
- `schedule(task, intervalMs)` and `monitor(read, onChange, intervalMs)`
  run in process and return a stop function. They do not survive process exit.
- `createVault(absoluteDirectory, key)` stores named JSON records using
  AES-256-GCM. Supply a 32-byte Buffer from your secret store. Keep the key
  outside the directory. Expiry prevents loading but does not erase old files.
  `createWorkspace(name, { vault, options })` exposes open, checkpoint and
  close. Reopening restores checkpointed HTTP(S) tab URLs, which can trigger
  requests. It does not recreate unsaved forms or encrypt Chrome profiles.

## MCP and plugins

`buc mcp` uses stdio. Call status first. The default catalog permits
navigation, basic observations and extraction. Set BUC_ACTIONS to a
comma-separated list of tool names or use `createMcpServer(session)` with
your own domain policy and authorization. Never expose it to untrusted clients.
Plugins require a unique plugin_ name, description, Zod input schema,
run(args, signal) and explicit host authorization. Plugins run trusted code
in the host process and must honor cancellation themselves.

## Supervision dashboard

Import `mountDashboard` from `browser-use-control/dashboard` and include
`browser-use-control/dashboard.css` in the trusted renderer.

~~~js
const dashboard = mountDashboard(root, {
  sessions: [{ id: 'reports', name: 'Reports' }],
  command: (id, action) => window.supervisor.command(id, action)
});
window.supervisor.subscribe(event => dashboard.show('reports', event));
~~~

Forward onPreview events through a restricted host bridge. Map only pause,
resume and takeControl to the selected controller. Keep frames local and
call dashboard.destroy() on teardown. Headless takeover requires a visible
restart with explicit user consent.

## Electron live preview

Keep the controller in the main process. The following example assumes a
trusted local BrowserWindow named win, created after app readiness. Bind a
single session to that window, and remove the IPC handler on teardown.

~~~js
const { ipcMain, dialog, screen } = require('electron');
const { createBrowser, createBrowserResumePrompt } = require('browser-use-control');

const browser = createBrowser({
  screen,
  requestResume: createBrowserResumePrompt({ dialog, getWindow: () => win }),
  onPreview: event => win.webContents.send('agent-preview', event)
});
ipcMain.handle('agent-frame', (event, owner) => {
  if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return null;
  return browser.preview(owner);
});
win.once('closed', () => {
  ipcMain.removeHandler('agent-frame');
  browser.close().catch(console.error);
});
~~~

Pass **{ messageId, conversationId, requestId }** as the third argument to
browser.call for every action in the reply. Supply those IDs from your host.
Expose only the preview bridge in a context-isolated preload.

~~~js
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('agentPreview', {
  frame: owner => ipcRenderer.invoke('agent-frame', owner),
  subscribe: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('agent-preview', listener);
    return () => ipcRenderer.removeListener('agent-preview', listener);
  }
});
~~~

In a bundled renderer, supply a DOM container for the active reply.

~~~js
import { BrowserPreview } from 'browser-use-control/preview';
import 'browser-use-control/preview.css';

const replies = new Map();
const preview = new BrowserPreview({
  getFrame: owner => window.agentPreview.frame(owner),
  getStream: messageId => replies.get(messageId),
  isActive: conversationId => conversationId === 'chat-1'
});
replies.set('reply-1', { element: document.querySelector('#reply'), conversationId: 'chat-1' });
const unsubscribe = window.agentPreview.subscribe(event => preview.show(event));
// At completion call preview.finish('reply-1') before removing its map entry.
// On renderer teardown call unsubscribe().
~~~

Use BrowserPreview.snapshot(threadElement) to omit frames from saved HTML.
Previews may include private information and are for local display only.
Recognized password and OTP inputs are masked in agent screenshots. Visible
page text, other fields and local previews can still contain sensitive data.

## Computer use

The optional **browser-use-control/computer** entry point controls native
Windows applications. It runs in Node.js or Electron's main process. The
browser and native controllers can be used together or independently.
Importing the browser API grants no desktop access.

Install the optional native peers in your application. Use builds compatible
with your Node or Electron runtime and CPU architecture.

~~~sh
npm install node-window-manager@^2.2.4 @nut-tree-fork/nut-js@^4.2.6
~~~

The Windows provider needs node-window-manager and the local Windows
PowerShell UI Automation assemblies. Mouse gestures and hotkeys additionally
need nut-js. Window screenshots need Electron desktopCapturer.
No desktop service or network listener is started.

### Example with an Electron window

Run this in the main process after app readiness. Supply an application
window selected by the user. This example authorizes only window metadata.
It never authorizes text entry, screenshots or mouse input.

~~~js
const { desktopCapturer, powerMonitor } = require('electron');
const { createComputer, computerTools } = require('browser-use-control/computer');

async function readWindow(win) {
  const window_id = win.getNativeWindowHandle().readUInt32LE(0);
  const allowed = new Set(['computer_list_windows', 'computer_get_window_state']);
  const desktop = createComputer({
    windowIds: [window_id],
    desktopCapturer,
    powerMonitor,
    authorize: ({ action }) => allowed.has(action)
  });
  try {
    const definitions = computerTools().filter(t => allowed.has(t.function.name));
    const state = await desktop.call('computer_get_window_state', { window_id });
    return { definitions, state };
  } finally {
    await desktop.close();
  }
}
~~~

For external windows, select native window handles through a trusted host
picker. Keep the allowlist and permission decision outside the model.
Never forward arbitrary IPC arguments to createComputer. The host callback
receives **{ action, args, input, requestId, signal }** and must return true
to grant an action. It may await a native prompt. Honor signal cancellation.
A screenshot or UI tree may contain private information even for a read.
Provide an always-available host pause control.

### Architecture

1. Register **[...tools(), ...computerTools()]** or a filtered subset with the
   model. Desktop names start with computer_. Dispatch those to desktop.call
   and other names to browser.call. Pass **{ requestId: call.id }** as the
   third argument. Both APIs use JSON-compatible arguments and results.
2. Each desktop session validates the schema, window allowlist and unique
   request ID, then serializes commands and requests host approval. The
   Windows provider pins each approved handle to its original process.
3. The UI Automation worker communicates over private pipes. It gathers
   controls with runtime IDs. The model receives an observation_id and a
   short element_id. Actions resolve that control again in the target window.
4. The screenshot path requests a window thumbnail, returns JPEG base64 and
   maps image pixels to physical window bounds. Pointer operations recheck
   foreground ownership, geometry and hit targets. Native input affects the
   real desktop. Avoid concurrent user or agent input.
5. References last 30 seconds. The session keeps at most 16 and clears them
   on input or pause. On refresh_required observe again. A successful
   dispatch may return verification unconfirmed. Check the new state before
   repeating input, especially after outcome unknown.

| Tools | Typical workflow |
| --- | --- |
| computer_list_windows, computer_get_window_state | Inspect only the approved windows and check which is active. |
| computer_focus_window, computer_resize_window | Activate a target or change its dimensions. |
| computer_get_screen_elements, computer_perform_element_action | Find controls by accessible name, type, panel or automation ID. Invoke, focus, select, toggle, expand, collapse, set_value or set_range. |
| computer_type_text, computer_press_hotkey | Insert single-line Unicode into a freshly observed focused field, or press a key chord. |
| computer_take_screenshot, computer_move_mouse, computer_click_mouse, computer_scroll, computer_drag_drop | Capture an approved foreground window and use its screenshot_id for one gesture. Coordinates are relative to the returned image. |

### Desktop lifecycle and limits

Use **desktop.pause()** to cancel queued work and invalidate references.
With Electron powerMonitor, lock and suspend also pause the session. Unlocking
requires an explicit **desktop.resume()**. Use **desktop.runtime()** for status
and **await desktop.close()** when finished. Already dispatched OS actions
cannot be undone by pause. Decisions can be interrupted while waiting for
authorization. Native operations may need to finish before shutdown.

Window targeting is a guard against mistakes. It cannot sandbox global
shortcuts, application side effects, focus races or changing pixels.
Screenshots are unmasked. Do not expose private applications to untrusted
agents. The tool set excludes shell commands, file operations, clipboard
access, process termination and arbitrary scripts.

For another OS, supply a trusted **provider** implementing window(id),
observe(state, args, signal), capture(state, signal), input(action, state,
args, reference, signal) and optionally close(). Use the Windows provider
and tests as the contract. Providers must enforce live target ownership,
abort checks and input release themselves. The built-in driver is Windows only.


## Desktop host integration

The computer entry point also exports createDesktop. Pass Electron screen,
dialog, clipboard and globalShortcut, a host authorize callback, and a map
of trusted application launch callbacks. Methods include displays, arrange,
launch, readText, writeText, pickFile and saveFile. The emergencyStop method
registers a global pause shortcut for an array of controllers and returns
an unregister function. These methods are host-only. Window placement uses
display work areas, so verify coordinates on mixed-DPI systems.

## Docker and diagnostics

Run `npm run typecheck`, `npm test` and `npm run benchmark` in the checkout.
The benchmark compares full and incremental observations on a local fixture.
Build the Linux CLI image with `docker build -t browser-use-control:local .`.
It runs as the node user and defaults to MCP over stdio. Chromium needs
permission to create namespaces. Docker Desktop's default restrictions may
prevent startup. The isolated smoke test used a disposable container with
networking disabled, no mounted files and SYS_ADMIN added for Chromium's
sandbox. This is a broad capability. Use an isolated environment with a
reviewed container policy before allowing network access.

## Deployment boundaries

Keep agent input separate from host permissions, profile paths and IPC.
Do not load untrusted content into the privileged renderer. `blockedDomains`
checks explicit navigation and new-tab URLs. It also configures Puppeteer's
experimental Chrome network filter for links, redirects and subresources,
including subdomains and non-default ports. Use Chrome for this feature.
Support in other browsers is unverified. The filter does not cover all network
traffic, including WebRTC and WebTransport. Use network isolation for untrusted
workloads and obtain user approval for consequential actions.

Run **npm test** for the local browser and renderer tests. You can set
PUPPETEER_EXECUTABLE_PATH for the test browser. The original AI-OS client
remains independent of this package.

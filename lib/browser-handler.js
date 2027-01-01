// browser-handler.js

const { createHash, randomUUID } = require('node:crypto');
const { waitForCondition, bindDialogs } = require('./browser-reliability');
const dataTools = require('./data');
const fileTools = require('./files');
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const os = require('os');
const { findBrowserExecutable } = require('./browser-locations');
const { showBrowserCursor } = require('./browser-cursor');
const { getTypingSpeed, typeWithSpeed } = require('./typing-input');
const { SENSITIVE_FIELDS, waitForViewReady, captureMaskedView } = require('./browser-observation');

// JPEG quality for the page images handed to the model. High enough that small
// text stays legible, low enough that a view stays well under 100KB on the round
// trip through storage. Not user-facing: lowering it degrades what the agent can
// read, and raising it only costs latency.
const SCREENSHOT_QUALITY = 72;

// Bounds for the headless viewport. The floor keeps desktop layouts from
// collapsing to a mobile breakpoint; the ceiling stops a 4K display from
// producing screenshots that cost upload time and tokens for no extra detail.
const HEADLESS_VIEWPORT = { minWidth: 1280, maxWidth: 1920, minHeight: 720, maxHeight: 1080 };

// Reserve disjoint numeric ID ranges for concurrent observations across tabs.
let observationSequence = 0;

const isWait = action => action === 'wait_for_element' || action === 'wait_for';

class BrowserHandler {

    constructor(eventEmitter, appDataPath, settings, { executablePath, screen, files, maskSelectors = [], onDialog, requestResume, resumeTimeoutMs = 60000, authorize }) {
        this.executablePath = executablePath;
        this.screen = screen;
        this.files = files;
        this.maskSelectors = maskSelectors.join(', ');
        this.onDialog = onDialog;
        this.authorizeComputerUse = authorize;
        this.eventEmitter = eventEmitter;
        this.appDataPath = appDataPath;
        this.settings = settings;

        this.managedBrowserProcess = null;
        this.browser = null;
        this.page = null;
        this.isConnected = false;
        this.commandQueue = Promise.resolve();
        this.pendingWaits = new Set();
        this.recentActionIds = new Set();
        this.isProcessingCommand = false;
        this.idleTimer = null;
        // Set while a user-initiated sign-in window is open so the idle reaper
        // cannot close Chrome out from under someone entering a password.
        this.signInPending = false;
        this.controlMode = 'agent';
        this.commandGeneration = 0;
        this.runtimeState = 'stopped';
        this.activeVisibility = null;
        this.activity = [];
        this.currentActivity = null;
        this.tabIds = new WeakMap();
        this.nextTabId = 1;
        this.manualActionsPending = 0;
        this.requestResume = requestResume;
        this.resumeTimeoutMs = resumeTimeoutMs;
        this.resumeRequest = null;
        this.declinedResumeGeneration = null;
        this.needsFreshView = false;
    }

    runtimeSnapshot() {
        return {
            state: this.runtimeState,
            connected: this.isConnected,
            busy: this.isProcessingCommand,
            transitioning: this.manualActionsPending > 0,
            control: this.controlMode,
            mode: this.activeVisibility,
            preferredMode: this.settings.get().visibility,
            activity: this.activity.map(entry => ({ ...entry })),
        };
    }

    // Observation never launches or reconnects Chrome and never joins its work queue.
    async getRuntime() {
        const snapshot = this.runtimeSnapshot();
        const browser = this.browser;
        if (!this.isConnected || !browser) return { success: true, ...snapshot, tabs: [] };
        try {
            const pages = await browser.pages();
            const tabs = await Promise.all(pages.map(async page => {
                if (!this.tabIds.has(page)) this.tabIds.set(page, String(this.nextTabId++));
                return { id: this.tabIds.get(page), title: await page.title().catch(() => ''),
                    url: page.url(), active: page === this.page };
            }));
            return { success: true, ...this.runtimeSnapshot(), tabs };
        } catch (error) {
            return { success: false, ...this.runtimeSnapshot(), tabs: [], error: 'Could not read browser tabs. Refresh to retry.' };
        }
    }

    pauseAutomation() {
        this.previewOwner = null;
        for (const controller of this.pendingWaits) controller.abort();
        this.resumeRequest?.resolve(false);
        this.controlMode = 'manual';
        this.commandGeneration += 1;
        this._clearIdleTimer();
        return { success: true, ...this.runtimeSnapshot() };
    }

    resumeAutomation() {
        if (this.isProcessingCommand || this.manualActionsPending) return { success: false, error: 'Wait for the current action to finish before resuming.' };
        this.controlMode = 'agent';
        this.needsFreshView = true;
        this.resumeRequest?.resolve(true);
        this.signInPending = false;
        if (this.isConnected || this.managedBrowserProcess) this._touchIdle();
        return { success: true, ...this.runtimeSnapshot() };
    }

    _requestAutomationResume() {
        if (this.controlMode === 'agent') return Promise.resolve(true);
        const generation = this.commandGeneration;
        if (this.resumeRequest?.generation === generation) return this.resumeRequest.promise;
        if (!this.requestResume || this.declinedResumeGeneration === generation) return Promise.resolve(false);
        const request = { generation, controller: new AbortController() };
        const answer = new Promise(resolve => { request.resolve = resolve; });
        this.resumeRequest = request;
        const timeout = setTimeout(() => request.resolve(false), this.resumeTimeoutMs);
        request.promise = answer.then(allowed => {
            if (allowed && generation === this.commandGeneration && this.controlMode === 'manual') this.resumeAutomation();
            const resumed = generation === this.commandGeneration && this.controlMode === 'agent';
            if (!resumed && generation === this.commandGeneration) this.declinedResumeGeneration = generation;
            return resumed;
        }).finally(() => {
            clearTimeout(timeout);
            request.controller.abort();
            if (this.resumeRequest === request) this.resumeRequest = null;
        });
        Promise.resolve().then(() => this.requestResume({ signal: request.controller.signal }))
            .then(allowed => request.resolve(allowed === true), error => {
                console.warn('[Browser] Resume prompt failed:', error.message);
                request.resolve(false);
            });
        return request.promise;
    }

    async _handlePausedCommand(payload) {
        // Finish any active browser/user action before offering to return control.
        const generation = this.commandGeneration;
        if (this.requestResume) {
            let timer;
            const ready = await Promise.race([
                this.commandQueue.then(() => true),
                new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.min(this.resumeTimeoutMs, 30000)); }),
            ]).finally(() => clearTimeout(timer));
            if (!ready) {
                this._emitResult(payload?.request_id, { status: 'error', paused: true,
                    error: 'The current browser action is still finishing. Browser automation stays paused. Resume it in Settings > Browser after that action finishes, then continue this task.' });
                return;
            }
        }
        if (generation !== this.commandGeneration) {
            this._emitResult(payload?.request_id, { status: 'error', paused: true, error: 'Browser control changed while this request was waiting. Read browser status again before continuing.' });
            return;
        }
        const resumed = await this._requestAutomationResume();
        if (resumed && generation === this.commandGeneration) return this._enqueueCommand(payload);
        this._emitResult(payload?.request_id, { status: 'error', paused: true,
            error: 'Browser automation is paused. Resume browser actions in Settings > Browser, even if Chrome is closed, then continue this task. Do not retry automatically.' });
    }

    async _pointAt(target, action) {
        const preview = this.activeVisibility !== 'visible';
        const owner = this.previewOwner;
        if (preview && !owner) return;
        const page = this.page;
        const generation = this.commandGeneration;
        const mode = this.controlMode;
        const publish = async () => {
            if (owner !== this.previewOwner || page !== this.page) return;
            try {
                const frame = await this.getPreview(owner, true);
                if (frame && owner === this.previewOwner) this.eventEmitter.emit('browser-preview', { ...owner, liveFrame: frame });
            } catch (error) {
                console.warn('[Browser] Cursor frame unavailable:', error.name);
            }
        };
        await showBrowserCursor(page, target, action, preview, preview ? publish : undefined);
        if (generation !== this.commandGeneration || this.controlMode !== mode || page !== this.page) {
            throw new Error('Browser control changed during pointer movement.');
        }
    }

    _bindPreview({ message_id: messageId, conversation_id: conversationId }) {
        if (!messageId || !conversationId || this.controlMode !== 'agent' ||
            !this.isConnected || !['headless', 'background'].includes(this.activeVisibility)) {
            this.previewOwner = null;
            return;
        }
        if (this.previewOwner?.messageId !== messageId || this.previewOwner.conversationId !== conversationId) {
            this.previewOwner = { messageId, conversationId, mode: this.activeVisibility };
        }
        this.previewExpires = Date.now() + 15000;
        this.eventEmitter.emit('browser-preview', this.previewOwner);
    }

    async _recordPreviewStep({ message_id, conversation_id, request_id, action }, result) {
        const owner = this.previewOwner;
        if (!owner || owner.messageId !== message_id || owner.conversationId !== conversation_id ||
            !request_id || action === 'status' || isWait(action)) return;
        try {
            const frame = await this.getPreview(owner, true);
            if (frame && owner === this.previewOwner) {
                this.eventEmitter.emit('browser-preview', { ...owner, step: {
                    id: request_id, action, failed: result.status === 'error', frame
                } });
            }
        } catch (error) {
            // Losing a frame on navigation must never change the action outcome.
            console.warn('[Browser] Step preview unavailable:', error.name);
        }
    }

    async getPreview({ messageId, conversationId }, recording = false) {
        const owner = this.previewOwner;
        if (!owner || owner.messageId !== messageId || owner.conversationId !== conversationId ||
            (!this.isProcessingCommand && Date.now() > this.previewExpires)) return null;
        const page = this.page;
        if (!this.isConnected || !page || this.manualActionsPending ||
            !['background', 'headless'].includes(this.activeVisibility)) return null;
        // A transient local frame, independent of agent screenshot uploads.
        const session = await page.createCDPSession();
        try {
            const options = { format: 'jpeg', quality: 60, ...await this._viewportCapture(page) };
            const { data } = await session.send('Page.captureScreenshot', options, { timeout: recording ? 900 : 2500 });
            return this.previewOwner === owner && this.isConnected && this.page === page &&
                this.activeVisibility === owner.mode ? data : null;
        } finally {
            await session.detach().catch(() => {});
        }
    }

    _windowBounds() {
        const area = this.screen?.getPrimaryDisplay().workArea || { x: 0, y: 0, width: 1280, height: 800 };
        const width = Math.min(1440, Math.round(area.width * 0.9));
        const height = Math.min(960, Math.round(area.height * 0.9));
        return { width, height, left: area.x + Math.floor((area.width - width) / 2),
            top: area.y + Math.floor((area.height - height) / 2) };
    }

    async _showWindow() {
        if (this.activeVisibility === 'headless') {
            return { success: false, requiresRestart: true, error: 'Headless mode has no window. Restart visibly to take control. This closes open tabs and unsaved page changes.' };
        }
        let session;
        try {
            if (this.hiddenWindow?.isWindow() && this.hiddenWindow.processId === this.managedBrowserProcess?.pid) {
                this.hiddenWindow.show();
            }
            this.hiddenWindow = null;
            session = await this.page.createCDPSession();
            const { windowId } = await session.send('Browser.getWindowForTarget');
            await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
            await session.send('Browser.setWindowBounds', { windowId, bounds: this._windowBounds() });
            await this.page.bringToFront();
            this.activeVisibility = 'visible';
            return { success: true, url: this.page.url() };
        } finally {
            if (session) await session.detach().catch(() => {});
        }
    }

    async takeControl() {
        return this._runManualAction(async () => {
            if (!this.isConnected || !this.page) return { success: false, error: 'The browser is not connected. Open it to sign in.' };
            try { return await this._showWindow(); }
            catch (error) { return { success: false, error: 'Automation is paused, but the window could not be shown. Try opening it again.' }; }
        });
    }

    async stopAutomation() {
        return this._runManualAction(async () => {
            await this.closeBrowser();
            return { success: true, ...this.runtimeSnapshot() };
        });
    }

    async restartBrowser({ visible = false } = {}) {
        return this._runManualAction(async () => {
            await this.closeBrowser();
            const launch = await this._launchManagedBrowser(visible ? 'visible' : undefined);
            if (!launch.ok) return { success: false, error: launch.error };
            this.signInPending = true;
            return { success: true, ...this.runtimeSnapshot() };
        });
    }

    _runManualAction(task) {
        this.pauseAutomation();
        this.manualActionsPending += 1;
        return this._serialize(task).finally(() => { this.manualActionsPending -= 1; });
    }

    _getBrowserPaths() {
        let executablePath;
        try {
            executablePath = this.executablePath || findBrowserExecutable({
                platform: process.platform,
                env: process.env,
                homeDir: os.homedir(),
                exists: (candidate) => fs.existsSync(candidate),
            });
            if (!executablePath) return null;
        } catch (error) {
            console.error('Error getting browser executable path:', error);
            return null;
        }
        const userDataDir = path.join(this.appDataPath, 'aios-browser-profile');
        if (!fs.existsSync(userDataDir)) {
            fs.mkdirSync(userDataDir, { recursive: true });
        }
        return { executablePath, userDataDir };
    }

    async _stabilizeAfterInteraction(timeoutMs = 5000) {
        if (!this.page) return;

        await waitForViewReady(this.page, Math.min(timeoutMs, 2000));
    }

    /**
     * Runs a task only once everything already queued has finished, so nothing
     * ever touches the same page or process concurrently. Both agent commands and
     * user-initiated actions go through here; the sign-in flow closes and
     * relaunches Chrome, which would corrupt a command running at the same time.
     */
    _serialize(task) {
        // Runs on both settle paths so one failed task cannot stall the queue.
        const result = this.commandQueue.then(task, task);
        this.commandQueue = result.then(() => {}, () => {});
        return result;
    }

    _enqueueCommand(commandPayload) {
        if (this.controlMode !== 'agent') {
            return this._handlePausedCommand(commandPayload);
        }
        this._clearIdleTimer();
        const generation = this.commandGeneration;
        // Reporting and bookkeeping live inside the serialized task so the next
        // queued command cannot start before this one has released the flag.
        let pendingRead;
        return this._serialize(async () => {
            if (this.controlMode !== 'agent' || generation !== this.commandGeneration) {
                this._emitResult(commandPayload?.request_id, { status: 'error', paused: true,
                    error: 'Browser automation was paused by the user. Wait for the user to resume; do not retry this action automatically.' });
                return;
            }
            if (this.needsFreshView && !['status', 'get_view', 'list_tabs', 'navigate', 'open_new_tab', 'switch_to_tab', 'go_back', 'go_forward', 'refresh'].includes(commandPayload.action)) {
                this._emitResult(commandPayload.request_id, { status: 'error', refresh_required: true,
                    error: 'The browser was under user control. Call get_view before interacting with the page again; old element IDs and coordinates may be stale.' });
                return;
            }
            this.isProcessingCommand = true;
            this.currentActivity = { id: commandPayload.request_id, action: String(commandPayload.action), at: Date.now(), status: 'working' };
            this.activity.unshift(this.currentActivity);
            this.activity.length = Math.min(this.activity.length, 30);
            try {
                if (isWait(commandPayload.action)) {
                    // Release the queue only after authorization and binding to the source page.
                    let bound;
                    const ready = new Promise(resolve => { bound = resolve; });
                    const activity = this.currentActivity;
                    pendingRead = this.handleCommand(commandPayload, () => bound()).finally(bound);
                    await ready;
                    if (activity.status === 'working') activity.status = 'waiting';
                } else {
                    await this.handleCommand(commandPayload);
                }
            } catch (error) {
                const action = commandPayload?.action || 'unknown';
                const requestId = commandPayload?.request_id;
                console.error(`BrowserHandler queue error while processing '${action}':`, error?.message || error);
                if (requestId) {
                    this._emitResult(requestId, { status: 'error', error: `Internal queue error: ${error?.message || String(error)}` });
                }
            } finally {
                this.isProcessingCommand = false;
                this.currentActivity = null;
                // Armed only after the queue drains, so a long run of commands
                // never races the reaper.
                this._touchIdle();
            }
        }).then(() => pendingRead);
    }

    /**
     * Size for headless runs only. A headful window inherits a real size from the
     * desktop, but headless Chrome has no window and falls back to 800x600, which
     * would shrink every screenshot and desync the element bounds the model clicks
     * by. Matching the user's own screen keeps sites rendering the layout they
     * would see themselves.
     */
    _headlessViewport() {
        try {
            if (!this.screen) return { width: 1440, height: 900 };
            const { width, height } = this.screen.getPrimaryDisplay().workAreaSize;
            return {
                width: Math.min(HEADLESS_VIEWPORT.maxWidth, Math.max(HEADLESS_VIEWPORT.minWidth, width)),
                height: Math.min(HEADLESS_VIEWPORT.maxHeight, Math.max(HEADLESS_VIEWPORT.minHeight, height))
            };
        } catch (error) {
            console.warn('BrowserHandler: could not read display size, using 1440x900:', error.message);
            return { width: 1440, height: 900 };
        }
    }

    /**
     * Chrome bakes these flags in at spawn time, so a visibility change only takes
     * effect on the next launch. Saving preferences never interrupts active work.
     */
    _launchArgs(visibility) {
        const args = [
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding'
        ];

        if (visibility === 'headless') {
            const { width, height } = this._headlessViewport();
            args.push(`--window-size=${width},${height}`);
        } else {
            const { left, top, width, height } = this._windowBounds();
            args.push(`--window-position=${left},${top}`, `--window-size=${width},${height}`);
            if (visibility === 'background' && process.platform !== 'win32') args.push('--start-minimized');
        }

        return args;
    }

    /**
     * @param {string} [visibilityOverride] Forces a mode for this launch only,
     *   used by the sign-in flow which always needs a window the user can see.
     * @returns {Promise<{ok: boolean, error?: string}>}
     */

    async _launchManagedBrowser(visibility = this.settings.get().visibility) {
        if (this.isConnected) return { ok: true };
        const paths = this._getBrowserPaths();
        if (!paths) return { ok: false, error: 'Install Chrome, Chromium, Brave or Edge, or supply executablePath.' };
        this.activeVisibility = visibility;
        this.runtimeState = 'starting';
        try {
            // Only the child process owns the other end of this pipe. Never attach to an existing debug port.
            const browser = await puppeteer.launch({
                executablePath: paths.executablePath,
                userDataDir: paths.userDataDir,
                pipe: true,
                ...this.settings.networkPolicy(),
                headless: visibility === 'headless',
                defaultViewport: visibility === 'headless' ? this._headlessViewport() : null,
                args: this._launchArgs(visibility)
            });
            this.browser = browser;
            this.managedBrowserProcess = browser.process();
            await this.files.bind(browser);
            this.bindDialogs = bindDialogs(browser, this.onDialog,
                () => this.browser === browser && this.controlMode === 'agent', this.pendingWaits);
            const pages = await browser.pages();
            pages.forEach(this.bindDialogs);
            this.page = pages[0] || await browser.newPage();
            this.bindDialogs(this.page);
            if (visibility === 'visible') await this._showWindow();
            if (visibility === 'background' && process.platform === 'win32') {
                const { windowManager } = require('node-window-manager');
                this.hiddenWindow = windowManager.getWindows().find(win =>
                    win.processId === this.managedBrowserProcess.pid && win.getBounds().width > 300);
                if (!this.hiddenWindow) throw new Error('Cannot find the managed window.');
                this.hiddenWindow.hide();
            }
            this.isConnected = true;
            this.runtimeState = 'connected';
            browser.once('disconnected', () => {
                if (this.browser !== browser) return;
                this.isConnected = false;
                this.browser = this.page = this.managedBrowserProcess = null;
                this.runtimeState = 'disconnected';
            });
            return { ok: true };
        } catch (error) {
            await this.closeBrowser();
            return { ok: false, error: error.message };
        }
    }

    async closeBrowser() {
        this.previewOwner = null;
        this.hiddenWindow = null;
        for (const controller of this.pendingWaits) controller.abort();
        this._clearIdleTimer();
        this.signInPending = false;
        const browser = this.browser;
        const ownedProcess = this.managedBrowserProcess;
        // Relinquish references first so delayed disconnect/exit events from this
        // instance cannot clear a replacement browser during an explicit restart.
        this.browser = null;
        this.managedBrowserProcess = null;
        this.page = null;
        this.isConnected = false;
        let exited;
        if (ownedProcess && ownedProcess.exitCode === null) {
            exited = new Promise(resolve => {
                const timer = setTimeout(() => {
                    ownedProcess.removeListener('close', onClose);
                    resolve(false);
                }, 5000);
                const onClose = () => { clearTimeout(timer); resolve(true); };
                ownedProcess.once('close', onClose);
            });
        }
        if (browser) {
            // The managed profile belongs to this app. Ask Chrome to release it
            // cleanly before another process opens its databases and file locks.
            if (ownedProcess) {
                let timeout;
                await Promise.race([browser.close().catch(() => {}), new Promise(resolve => { timeout = setTimeout(resolve, 4000); })])
                    .finally(() => clearTimeout(timeout));
            }
            else await browser.disconnect().catch(() => {});
        }
        if (ownedProcess && !browser && ownedProcess.exitCode === null) ownedProcess.kill();
        const didExit = exited ? await exited : true;
        if (!didExit && ownedProcess.exitCode === null) {
            ownedProcess.kill();
            await new Promise(resolve => {
                const timer = setTimeout(() => { ownedProcess.removeListener('close', onClose); resolve(); }, 2000);
                const onClose = () => { clearTimeout(timer); resolve(); };
                ownedProcess.once('close', onClose);
            });
        }
        this.runtimeState = 'stopped';
        this.activeVisibility = null;
    }

    _clearIdleTimer() {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    _touchIdle() {
        this._clearIdleTimer();
        if (!this.isConnected || this.controlMode === 'manual' || this.pendingWaits.size) return;
        this.signInPending = false;
        const minutes = this.settings.get().idleCloseMinutes;
        if (!minutes) return;
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            if (this.isProcessingCommand || this.signInPending) return;
            this._serialize(() => this.closeBrowser()).catch(error => console.error('Idle close failed:', error.message));
        }, minutes * 60_000);
    }

    /** Activate headless tabs too: background targets can stall accessibility queries. */
    async _focusPage() {
        if (!this.page) return;
        const mode = this.activeVisibility || this.settings.get().visibility;
        if (mode !== 'visible' && mode !== 'headless') return;
        await this.page.bringToFront().catch(() => {});
    }

    async _viewportCapture(page) {
        if (this.activeVisibility !== 'background') return {};
        // Hidden Chrome may stop painting its window surface. Request a fresh
        // render of just the current viewport, preserving scroll coordinates.
        const clip = await page.evaluate(() => ({
            x: visualViewport.pageLeft, y: visualViewport.pageTop,
            width: visualViewport.width, height: visualViewport.height, scale: 1,
        }));
        return { captureBeyondViewport: true, clip };
    }

    async _screenshotState(page) {
        return page.evaluate(seed => {
            document.__aiosDocumentToken ??= seed;
            return [document.__aiosDocumentToken, location.href, scrollX, scrollY,
                innerWidth, innerHeight, devicePixelRatio, visualViewport?.scale];
        }, randomUUID());
    }

    async _captureForCoordinates(page) {
        const before = JSON.stringify(await this._screenshotState(page));
        const bytes = await captureMaskedView(page, { encoding: 'base64', type: 'jpeg',
            quality: SCREENSHOT_QUALITY, ...await this._viewportCapture(page) }, this.maskSelectors);
        const after = JSON.stringify(await this._screenshotState(page));
        const token = before === after ? createHash('sha256').update(after).update(bytes).digest('hex') : null;
        return { bytes, token };
    }

    async _semanticControl({ action, role, name, frame_url, scope_role, scope_name, text, expect_popup = false }) {
        if (typeof role !== 'string' || !/^[a-z]+$/.test(role) || typeof name !== 'string' || !name.trim()) {
            throw new Error('An accessible role and nonempty exact name are required.');
        }
        const generation = this.commandGeneration;
        const matches = [];
        try {
            for (const frame of this.page.frames()) {
                if (frame_url && frame.url() !== frame_url) continue;
                const root = await frame.$('html');
                if (!root) continue;
                try {
                    const scopes = [];
                    try {
                        if (scope_role || scope_name) {
                            if (!scope_role || !scope_name) throw new Error('Specify both scope role and scope name.');
                            for await (const scope of root.queryAXTree(scope_name, scope_role)) scopes.push(scope);
                        }
                        for (const parent of scope_role ? scopes : [root]) {
                            for await (const element of parent.queryAXTree(name, role)) {
                                matches.push(element);
                                if (matches.length > 1) break;
                            }
                            if (matches.length > 1) break;
                        }
                    } finally {
                        await Promise.all(scopes.map(scope => scope.dispose()));
                    }
                } finally {
                    await root.dispose();
                }
                if (matches.length > 1) break;
            }
            if (matches.length !== 1) {
                return { status: 'error', outcome: 'not_executed', code: matches.length ? 'ambiguous' : 'missing',
                    error: matches.length ? 'Ambiguous accessible control.' : 'Accessible control was not found.' };
            }
            const [element] = matches;
            if (action === 'inspect_control') {
                return { status: 'success', role, name, ...await element.evaluate((el, sensitive) => ({
                    text: el.matches(sensitive) ? '[redacted]' : (el.innerText || '').slice(0, 500),
                    checked: el.matches('input[type=checkbox], input[type=radio]') ? el.checked : el.getAttribute('aria-checked'),
                    disabled: el.matches(':disabled, [aria-disabled=true]')
                }), SENSITIVE_FIELDS) };
            }
            await element.scrollIntoView();
            // clickablePoint uses top-level viewport coordinates, including iframe offsets.
            // Verify the receiving element at each frame boundary before dispatch.
            const point = await element.clickablePoint();
            await this._pointAt({ ...point }, action === 'fill_control' ? 'Typing' : 'Click');
            let frame = element.frame;
            const owners = [];
            try {
                while (frame.parentFrame()) {
                    owners.unshift(await frame.frameElement());
                    frame = frame.parentFrame();
                }
                for (const owner of [...owners, element]) {
                    if (!owner) throw new Error('Target frame detached.');
                    const hit = await owner.evaluate((el, point) => {
                        const receiver = el.getRootNode().elementFromPoint(point.x, point.y);
                        const rect = el.getBoundingClientRect();
                        return {
                            valid: el.isConnected && !el.matches(':disabled, [aria-disabled=true]') && el.contains(receiver),
                            left: rect.left + el.clientLeft, top: rect.top + el.clientTop
                        };
                    }, point);
                    if (!hit.valid) return { status: 'error', outcome: 'not_executed', error: 'Control is covered or disabled.' };
                    point.x -= hit.left;
                    point.y -= hit.top;
                }
            } finally {
                await Promise.all(owners.filter(Boolean).map(owner => owner.dispose()));
            }
            if (this.controlMode !== 'agent' || this.commandGeneration !== generation) {
                return { status: 'error', paused: true, outcome: 'not_executed', error: 'Browser control changed.' };
            }
            if (action === 'fill_control') {
                if (typeof text !== 'string' || text.length > 100000) throw new Error('Invalid replacement text.');
                const editable = await element.evaluate(el => el.isContentEditable ||
                    (el.matches('textarea, input:not([type]), input:is([type=text], [type=search], [type=email], [type=url], [type=tel], [type=password])') && !el.readOnly));
                if (!editable) throw new Error('Target is not editable.');
                await element.focus();
                const focused = () => element.evaluate(el => el.isConnected && el.getRootNode().activeElement === el);
                if (!await focused()) throw new Error('Target could not receive focus.');
                const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
                await this.page.keyboard.down(modifier);
                try {
                    await element.press('a');
                } finally {
                    await this.page.keyboard.up(modifier);
                }
                const send = async (value, instant) => {
                    if (!await focused()) throw new Error('Target lost focus during typing. Inspect the current value.');
                    if (instant) await this.page.keyboard.sendCharacter(value);
                    else await this.page.keyboard.type(value);
                };
                if (text) {
                    await typeWithSpeed(text, getTypingSpeed(this.settings), {
                        insertText: value => send(value, true), typeCharacter: value => send(value, false)
                    });
                } else {
                    await element.press('Backspace');
                }
                const verified = await element.evaluate((el, expected) =>
                    el.isConnected && (el.value ?? el.innerText) === expected, text);
                return { status: 'success', outcome: 'input_dispatched', verification: verified ? 'passed' : 'unconfirmed' };
            }
            if (!expect_popup) {
                await element.click();
                return { status: 'success', outcome: 'input_dispatched', verification: 'unconfirmed' };
            }
            const source = this.page;
            let onPopup;
            let timeout;
            const opened = new Promise(resolve => {
                onPopup = resolve;
                source.once('popup', onPopup);
                timeout = setTimeout(() => resolve(null), 5000);
            });
            try {
                await element.click();
                const popup = await opened;
                return { status: 'success', outcome: 'input_dispatched',
                    verification: popup ? 'passed' : 'unconfirmed', popup_url: popup?.url() };
            } finally {
                clearTimeout(timeout);
                source.off('popup', onPopup);
            }
        } finally {
            await Promise.all(matches.map(element => element.dispose()));
        }
    }

    async _typeText(commandPayload) {
        const { element_id, text } = commandPayload;
        if (!Number.isSafeInteger(element_id) || element_id < 0) throw new Error('Invalid element ID');
        if (typeof text !== 'string' || text.length > 100000) throw new Error('text must be a string of at most 100000 characters');
        const selector = `[data-aios-id="${element_id}"]`;
        const elementInfo = await this.page.$eval(selector, el => ({
            editable: el.isContentEditable || ['input', 'textarea'].includes(el.tagName.toLowerCase()) || el.getAttribute('role') === 'textbox',
            active: document.activeElement === el,
            disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
            readOnly: el.readOnly === true,
            nonText: el.tagName.toLowerCase() === 'input' && ['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'hidden', 'range', 'color'].includes(el.type),
        }));
        if (!elementInfo.editable || elementInfo.disabled || elementInfo.readOnly || elementInfo.nonText) throw new Error('Target is not an editable control');
        await this._pointAt(selector, 'Typing');
        if (!elementInfo.active) {
            await this.page.click(selector);
            await this.page.focus(selector);
        }
        const focused = await this.page.$eval(selector, el => el === document.activeElement || el.contains(document.activeElement));
        if (!focused) throw new Error('Target could not receive focus. Text was not sent.');
        if (commandPayload.clear_existing !== false) {
            const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
            try {
                await this.page.keyboard.down(modifier);
                await this.page.keyboard.press('a');
            } finally {
                await this.page.keyboard.up(modifier);
            }
            if (!text) await this.page.keyboard.press('Backspace');
        } else {
            await this.page.$eval(selector, el => {
                if (typeof el.setSelectionRange === 'function') {
                    try { el.setSelectionRange(el.value.length, el.value.length); return; } catch { /* Some input types have no text selection. */ }
                }
                if (el.isContentEditable) {
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    range.collapse(false);
                    const selection = window.getSelection();
                    selection.removeAllRanges();
                    selection.addRange(range);
                }
            });
        }
        const speed = getTypingSpeed(this.settings);
        await typeWithSpeed(text, speed, {
            insertText: value => this.page.keyboard.sendCharacter(value),
            typeCharacter: character => this.page.keyboard.type(character),
        });
        return speed;
    }

    async _wait(condition, onWaitBound) {
        const controller = new AbortController();
        this.pendingWaits.add(controller);
        try {
            const pending = waitForCondition(this.page, condition, controller.signal);
            onWaitBound?.();
            return await pending;
        } finally {
            this.pendingWaits.delete(controller);
            if (!this.isProcessingCommand) this._touchIdle();
        }
    }

    async handleCommand(commandPayload, onWaitBound) {
        const generation = this.commandGeneration;
        const { action, request_id } = commandPayload;
        const approval = new AbortController();
        const cancelled = Promise.withResolvers();
        this.pendingWaits.add(approval);
        approval.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
        try {
            await Promise.race([cancelled.promise, this.authorizeComputerUse({
                ...structuredClone(commandPayload), signal: approval.signal, sourceUrl: this.page?.url()
            })]);
        } catch (error) {
            this._emitResult(request_id, { status: 'error', error: 'Host denied browser action.', outcome: 'not_executed' });
            return;
        } finally {
            this.pendingWaits.delete(approval);
        }
        if (approval.signal.aborted || generation !== this.commandGeneration || this.controlMode !== 'agent') {
            this._emitResult(request_id, { status: 'error', paused: true, outcome: 'not_executed',
                error: 'Paused during host authorization.' });
            return;
        }
        this._bindPreview(commandPayload);
        if (!this.isConnected && !['status', 'list_tabs'].includes(action)) {
            this._emitResult(request_id, { status: 'error', error: 'Browser is not connected. Call status first.' });
            return;
        }
        // Reject explicit destinations before dispatch. Chrome also filters indirect requests.
        if (['navigate', 'open_new_tab'].includes(action) && this.settings.isBlocked(commandPayload.url)) {
            this._emitResult(request_id, {
                status: 'error', outcome: 'not_executed',
                error: 'The user has blocked this site for browser automation.'
            });
            return;
        }
        const mutates = !['status', 'list_tabs', 'get_view', 'inspect_control', 'read_page_text', 'extract_text', 'extract_table', 'list_frames', 'extract_data', 'audit_accessibility', 'list_downloads', 'read_pdf', 'wait_for_element', 'wait_for'].includes(action);
        if (mutates && request_id) {
            if (this.recentActionIds.has(request_id)) {
                this._emitResult(request_id, { status: 'error', duplicate_request: true, outcome: 'unknown',
                    error: 'This action request was already received. Inspect the current view before repeating input.' });
                return;
            }
            this.recentActionIds.add(request_id);
            if (this.recentActionIds.size > 256) this.recentActionIds.delete(this.recentActionIds.values().next().value);
        }
        try {
            if (commandPayload.element_id !== undefined) {
                const id = commandPayload.element_id;
                const valid = Number.isSafeInteger(id) && id > 0 && await this.page.evaluate(value => {
                    const nodes = document.querySelectorAll(`[data-aios-id="${value}"]`);
                    return nodes.length === 1 && document.__aiosElementIds?.get(nodes[0]) === String(value);
                }, id);
                if (!valid) {
                    this.recentActionIds.delete(request_id);
                    this._emitResult(request_id, { status: 'error', outcome: 'not_executed', refresh_required: true,
                        error: 'Element reference expired. Read the current document before acting.' });
                    return;
                }
            }
            // Defer the view until after an expected change, so IDs and pixels describe the verified page.
            let deferredView;
            const observe = afterAction => {
                if (!commandPayload.expect) return this.getView(true, { afterAction });
                deferredView = { afterAction };
                return { status: 'success' };
            };
            let result;
            switch (action) {
                case 'status':

                    if (!this.isConnected) {
                        const launch = await this._launchManagedBrowser();
                        if (!launch.ok) {
                            result = { status: 'disconnected', error: launch.error };
                            break;
                        }
                        this._bindPreview(commandPayload);
                    }
                    result = { status: 'connected', url: this.page.url() };
                    break;
                case 'navigate':
                    await this.page.goto(commandPayload.url, { waitUntil: 'domcontentloaded', timeout: 30000 });

                    result = await observe(false);
                    break;
                case 'read_page_text': {
                    const limit = commandPayload.max_chars ?? 4000;
                    if (!Number.isInteger(limit) || limit < 1 || limit > 16000) throw new Error('Invalid text limit.');
                    const query = commandPayload.query ?? '';
                    if (typeof query !== 'string' || query.length > limit) throw new Error('Query exceeds text budget or is not a string.');
                    const frames = [];
                    let remaining = limit;
                    const generation = this.commandGeneration;
                    for (const frame of this.page.frames()) {
                        if (commandPayload.frame_url && frame.url() !== commandPayload.frame_url) continue;
                        if (remaining < query.length) break;
                        const content = await frame.evaluate((max, query) => {
                            const text = document.body?.innerText?.trim() || '';
                            const index = text.indexOf(query);
                            if (index < 0) return null;
                            const start = Math.max(0, index - Math.min(120, Math.floor((max - query.length) / 2)));
                            const end = query ? Math.min(start + max, index + query.length + 240) : max;
                            return { text: text.slice(start, end), truncated: start > 0 || text.length > end };
                        }, remaining, query);
                        if (generation !== this.commandGeneration || this.controlMode !== 'agent') throw new Error('Browser control changed during read.');
                        if (!content) continue;
                        frames.push({ url: frame.url(), ...content });
                        remaining -= content.text.length;
                        if (!remaining) break;
                    }
                    result = { status: 'success', frames, ...(query && { query_applied: true }) };
                    break;
                }
                case 'fill_control':
                case 'inspect_control':
                case 'click_control':
                    result = await this._semanticControl(commandPayload);
                    // Only retry a missing lookup before any input or focus change.
                    if (result.code === 'missing') {
                        const source = this.page;
                        const url = source.url();
                        for (const delay of [150, 350]) {
                            await new Promise(resolve => setTimeout(resolve, delay));
                            if (generation !== this.commandGeneration || this.controlMode !== 'agent' ||
                                this.page !== source || source.isClosed() || source.url() !== url) break;
                            result = await this._semanticControl(commandPayload);
                            if (result.code !== 'missing') {
                                if (result.status === 'success') result.recovered = true;
                                break;
                            }
                        }
                    }
                    break;
                case 'get_view':
                    result = await this.getView(commandPayload.include_screenshot ?? true);
                    break;
                case 'click':
                    {
                        const clickSelector = `[data-aios-id="${commandPayload.element_id}"]`;

                        await this.page.$eval(clickSelector, el => {
                            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
                        });
                        await this._pointAt(clickSelector, 'Click');
                        await this.page.$eval(clickSelector, el => {
                            const rect = el.getBoundingClientRect();
                            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                            if (!el.contains(hit) && !(el.labels && Array.from(el.labels).some(label => label.contains(hit)))) {
                                throw new Error('Target is covered. Inspect the active dialog or current view.');
                            }
                        });

                        // Try standard click first
                        try {
                            await this.page.click(clickSelector, { timeout: 5000 });
                        } catch (clickError) {
                            // Only retry errors Puppeteer raises while resolving the hit point, before mouse input.
                            if (!/not clickable|not an element|no element found/i.test(clickError.message)) throw clickError;

                            await this.page.$eval(clickSelector, (el) => {
                                el.focus();
                                // Activation may replace the control.
                                el.click();
                                el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                                el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                            });
                        }
                    }

                    result = await observe(true);
                    break;
                case 'type': {
                    const typingSpeed = await this._typeText(commandPayload);

                    result = await observe(true);
                    result.typing_speed = typingSpeed;
                    if (result.status === 'success' && commandPayload.clear_existing !== false) {
                        result.verified = await this.page.$eval(`[data-aios-id="${commandPayload.element_id}"]`,
                            (el, expected) => ('value' in el ? el.value : el.innerText) === expected, commandPayload.text).catch(() => false);
                        result.verification = result.verified ? 'passed' : 'unconfirmed';
                    }
                    break;
                }
                case 'scroll':
                    await this._pointAt(null, commandPayload.direction === 'down' ? 'Scroll down' : 'Scroll up');
                    await this.page.evaluate(direction => window.scrollBy(0, direction === 'down' ? window.innerHeight * 0.8 : -window.innerHeight * 0.8), commandPayload.direction);

                    result = await observe(true);
                    break;
                case 'go_back':
                    await this.page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 });

                    result = await observe(true);
                    break;
                case 'go_forward':
                    await this.page.goForward({ waitUntil: 'domcontentloaded', timeout: 30000 });

                    result = await observe(true);
                    break;
                case 'list_tabs':
                    if (!this.isConnected) {
                        result = { status: 'disconnected', tabs: [], message: 'Browser is not connected.' };
                        break;
                    }
                    const pages = await this.browser.pages();
                    result = {
                        status: 'success',
                        tabs: await Promise.all(pages.map(async (p, i) => ({
                            index: i,
                            title: await p.title(),
                            url: p.url()
                        })))
                    };
                    break;
                case 'open_new_tab':
                    this.page = await this.browser.newPage();
                    this.bindDialogs(this.page);
                    await this.page.goto(commandPayload.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
                    await this._focusPage();
                    result = await observe(true);
                    break;
                case 'switch_to_tab':
                    const allPages = await this.browser.pages();
                    if (commandPayload.tab_index >= 0 && commandPayload.tab_index < allPages.length) {
                        this.page = allPages[commandPayload.tab_index];
                        await this._focusPage();
                        result = await observe(true);
                    } else {
                        result = { status: 'error', error: 'Invalid tab index.' };
                    }
                    break;
                case 'close_tab':
                    const pagesToClose = await this.browser.pages();
                    if (commandPayload.tab_index >= 0 && commandPayload.tab_index < pagesToClose.length) {
                        if (pagesToClose.length === 1) {
                            result = { status: 'error', error: 'Cannot close the last tab.' };
                            break;
                        }
                        await pagesToClose[commandPayload.tab_index].close();
                        const remainingPages = await this.browser.pages();
                        this.page = remainingPages[0];
                        await this._focusPage();
                        result = { status: 'success', message: `Tab ${commandPayload.tab_index} closed.` };
                    } else {
                        result = { status: 'error', error: 'Invalid tab index.' };
                    }
                    break;
                case 'hover':
                    await this._pointAt(`[data-aios-id="${commandPayload.element_id}"]`, 'Hover');
                    await this.page.hover(`[data-aios-id="${commandPayload.element_id}"]`);

                    result = await observe(true);
                    break;
                case 'focus_element':
                    {
                        const focusSelector = `[data-aios-id="${commandPayload.element_id}"]`;
                        await this.page.$eval(focusSelector, (el) => {
                            el.scrollIntoView({ behavior: 'instant', block: 'center' });
                        });
                        await this._pointAt(focusSelector, 'Focus');
                        await this.page.focus(focusSelector);
                    }
                    result = await observe(true);
                    break;
                case 'click_by_text':
                    {
                        const searchText = commandPayload.text;
                        const elementType = commandPayload.element_type || '';

                        // Build XPath or use text content matching
                        const match = await this.page.evaluateHandle(({ searchText, elementType }) => {
                            // Strategy 1: Exact text match across interactive elements
                            const interactiveSelectors = elementType
                                ? elementType
                                : 'a, button, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input[type="submit"], input[type="button"]';

                            const candidates = Array.from(document.querySelectorAll(interactiveSelectors));

                            // Try exact match first
                            let target = candidates.find(el => {
                                const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
                                return text === searchText;
                            });

                            // Try contains match
                            if (!target) {
                                const lowerSearch = searchText.toLowerCase();
                                target = candidates.find(el => {
                                    const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase();
                                    return text.includes(lowerSearch);
                                });
                            }

                            // Try aria-label match
                            if (!target) {
                                target = candidates.find(el => {
                                    const label = (el.getAttribute('aria-label') || '').toLowerCase();
                                    return label.includes(searchText.toLowerCase());
                                });
                            }

                            return target ?? null;
                        }, { searchText, elementType });

                        let clicked = { found: false };
                        try {
                            if (match.asElement()) {
                                const point = await match.evaluate(target => {
                                    target.scrollIntoView({ behavior: 'instant', block: 'center' });
                                    const rect = target.getBoundingClientRect();
                                    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                                });
                                await this._pointAt(point, 'Click');
                                clicked = await match.evaluate((target, { x, y }) => {
                                    if (!target.isConnected || !target.contains(document.elementFromPoint(x, y)) ||
                                        target.matches(':disabled, [aria-disabled=true]')) return { blocked: true };
                                    const text = target.innerText?.substring(0, 80) || '';
                                    target.click();
                                    return { found: true, text, tag: target.tagName };
                                }, point);
                            }
                        } finally {
                            await match.dispose();
                        }
                        if (clicked.blocked) {
                            result = { status: 'error', outcome: 'not_executed', error: 'Target is covered or disabled.' };
                        } else if (clicked.found) {

                            result = await observe(true);
                            result.message = `Clicked element with text: "${clicked.text}" (${clicked.tag})`;
                        } else {
                            result = { status: 'error', error: `No clickable element found with text: "${searchText}"` };
                        }
                    }
                    break;
                case 'drag_coordinates':
                case 'click_coordinates':
                    {
                        const cx = commandPayload.x;
                        const cy = commandPayload.y;
                        const drag = action === 'drag_coordinates';
                        if (drag && (!commandPayload.screenshot_token ||
                            ![cx, cy, commandPayload.end_x, commandPayload.end_y].every(Number.isSafeInteger))) {
                            result = { status: 'error', outcome: 'not_executed', error: 'Drag requires integer endpoints and a fresh screenshot token.' };
                            break;
                        }
                        await this._pointAt({ x: cx, y: cy }, drag ? 'Drag' : 'Click');
                        if (commandPayload.screenshot_token) {
                            const generation = this.commandGeneration;
                            const capture = await this._captureForCoordinates(this.page);
                            if (capture.token !== commandPayload.screenshot_token || generation !== this.commandGeneration || this.controlMode !== 'agent') {
                                result = { status: 'error', refresh_required: true, outcome: 'not_executed',
                                    error: 'Screenshot changed. Read a fresh screenshot before using coordinates.' };
                                break;
                            }
                        }
                        const mouse = this.page.mouse;
                        if (drag) {
                            await mouse.move(cx, cy);
                            await mouse.down();
                            try {
                                await this._pointAt({ x: commandPayload.end_x, y: commandPayload.end_y }, 'Drop');
                                await mouse.move(commandPayload.end_x, commandPayload.end_y, { steps: 16 });
                                await mouse.move(commandPayload.end_x, commandPayload.end_y);
                            } finally {
                                await mouse.up();
                            }
                        } else {
                            await mouse.click(cx, cy);
                        }
                    }

                    result = await observe(true);
                    break;
                case 'select_option': {
                    await this._pointAt(`[data-aios-id="${commandPayload.element_id}"]`, 'Select');
                    const selector = `[data-aios-id="${commandPayload.element_id}"]`;
                    const exists = await this.page.$eval(selector, (el, value) =>
                        Array.from(el.options ?? []).some(option => option.value === value), commandPayload.value);
                    if (!exists) {
                        result = { status: 'error', outcome: 'not_executed', error: 'Option not found.' };
                        break;
                    }
                    await this.page.select(selector, commandPayload.value);
                    const selected = await this.page.$eval(selector, (el, value) =>
                        Array.from(el.selectedOptions).some(option => option.value === value), commandPayload.value)
                        .catch(() => false);
                    result = await observe(true);
                    result.verification = selected ? 'passed' : 'unconfirmed';
                    break;
                }
                case 'press_key':
                    {
                        const keyInput = commandPayload.key;
                        // Support key combinations like "Control+Enter", "Shift+Tab", etc.
                        if (keyInput.includes('+')) {
                            const parts = keyInput.split('+');
                            const modifiers = parts.slice(0, -1);
                            const finalKey = parts[parts.length - 1];

                            for (const mod of modifiers) {
                                await this.page.keyboard.down(mod);
                            }
                            await this.page.keyboard.press(finalKey);
                            for (const mod of modifiers.reverse()) {
                                await this.page.keyboard.up(mod);
                            }
                        } else {
                            await this.page.keyboard.press(keyInput);
                        }
                    }

                    result = await observe(true);
                    break;
                case 'extract_text':
                    const text = await this.page.$eval(`[data-aios-id="${commandPayload.element_id}"]`, el => el.innerText);
                    result = { status: 'success', text: text };
                    break;
                case 'extract_table':
                    const markdownTable = await this.page.$eval(`[data-aios-id="${commandPayload.element_id}"]`, table => {
                        const headers = Array.from(table.querySelectorAll('th')).map(th => th.innerText.trim().replace(/\|/g, ''));
                        const rows = Array.from(table.querySelectorAll('tbody tr')).map(tr =>
                            Array.from(tr.querySelectorAll('td')).map(td => td.innerText.trim().replace(/\|/g, ''))
                        );
                        let markdown = `| ${headers.join(' | ')} |\n`;
                        markdown += `| ${headers.map(() => '---').join(' | ')} |\n`;
                        rows.forEach(row => {
                            markdown += `| ${row.join(' | ')} |\n`;
                        });
                        return markdown;
                    });
                    result = { status: 'success', table_markdown: markdownTable };
                    break;
                case 'refresh':
                    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });

                    result = await observe(true);
                    break;
                case 'wait_for_element':
                    result = await this._wait({ state: commandPayload.state ?? 'attached',
                        selector: commandPayload.selector, timeout: commandPayload.timeout }, onWaitBound);
                    break;
                case 'wait_for':
                    result = await this._wait(commandPayload.condition, onWaitBound);
                    break;
                default:
                    if (Object.hasOwn(dataTools.definitions, action)) result = await dataTools.run(this.page, commandPayload);
                    else if (Object.hasOwn(fileTools.definitions, action)) {
                        result = await this.files.run(this.page, commandPayload,
                            () => this.commandGeneration === generation && this.controlMode === 'agent');
                    } else result = { status: 'error', error: 'Unknown browser command.' };
            }
            if (['click', 'click_by_text', 'click_coordinates', 'drag_coordinates'].includes(action) &&
                result.status === 'error' && !result.paused && !result.refresh_required &&
                result.error?.startsWith('Failed to get page view:')) {
                result = { status: 'success', outcome: 'input_dispatched', observation_error: result.error,
                    verification: 'unconfirmed' };
            }
            if (commandPayload.expect && result.status === 'success') {
                const check = generation === this.commandGeneration && this.controlMode === 'agent'
                    ? await this._wait(commandPayload.expect)
                    : { status: 'error', cancelled: true, error: 'Control changed.' };
                if (deferredView && check.status === 'success') {
                    result = { ...result, ...await this.getView(true, deferredView) };
                }
                result.check = check;
                result.verification = check.status === 'success' ? 'passed' : 'unconfirmed';
                if (check.status !== 'success') {
                    result.status = 'error';
                    result.outcome ??= 'input_dispatched';
                    result.error = check.error;
                    result.refresh_required = true;
                }
            }
            result.execution_environment = this.activeVisibility === 'headless' ? 'headless_browser' : 'desktop_browser';
            if (mutates) {
                if (result.outcome === 'not_executed') this.recentActionIds.delete(request_id);
                result.retry_guidance = 'Use the returned view or inspect the current state before repeating this action.';
                result.verification ??= result.interactive_elements ? 'view_returned' : 'unconfirmed';
            }
            await this._recordPreviewStep(commandPayload, result);
            this._emitResult(request_id, result);
        } catch (error) {
            console.error(`BrowserHandler: Error executing browser command '${action}':`, error.message);
            this._emitResult(request_id, { status: 'error', error: error.message,
                ...(mutates ? { outcome: 'unknown', retry_guidance: 'Inspect the current view before repeating input.' } : {}) });
        }
    }

    async getView(includeScreenshot = true, { afterAction = false } = {}) {
        if (typeof includeScreenshot !== 'boolean') return { status: 'error', error: 'include_screenshot must be a boolean.' };
        if (!this.isConnected) return { status: 'error', error: 'Browser not connected.' };
        try {
            await this._stabilizeAfterInteraction(2000);
            const generation = this.commandGeneration;
            if (this.controlMode !== 'agent') return { status: 'error', paused: true, error: 'Browser automation is paused.' };
            const page = this.page;
            const observation = await page.evaluate(({ sensitiveFields, sequence }) => {
                // Comprehensive selector covering ALL interactive element types
                const selectors = [
                    'a[href]',
                    'button',
                    'input',
                    'textarea',
                    'select',
                    '[role="button"]',
                    '[role="link"]',
                    '[role="textbox"]',
                    '[role="searchbox"]',
                    '[role="combobox"]',
                    '[role="menuitem"]',
                    '[role="tab"]',
                    '[role="option"]',
                    '[role="switch"]',
                    '[role="checkbox"]',
                    '[role="radio"]',
                    '[contenteditable="true"]',
                    '[contenteditable=""]',
                    '[tabindex]:not([tabindex="-1"])',
                    '[onclick]',
                    '[data-action]',
                    '[data-testid]',
                    'summary',
                    'details',
                    'label[for]'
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
                        style.visibility !== 'hidden' &&
                        style.display !== 'none' &&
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
                        const role = el.getAttribute('role') || '';
                        const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
                        const label = (labelledBy.map(id => document.getElementById(id)?.textContent || '').join(' ').trim() ||
                            Array.from(el.labels || [], node => node.innerText).join(' ').trim()).slice(0, 100);
                        const type = el.getAttribute('type') || '';
                        const placeholder = el.getAttribute('placeholder') || '';
                        const ariaLabel = el.getAttribute('aria-label') || '';
                        const title = el.getAttribute('title') || '';
                        const name = el.getAttribute('name') || '';
                        const isEditable = el.isContentEditable || tag === 'textarea' || (tag === 'input' && !['checkbox','radio','submit','button','file','hidden','image','reset'].includes(type));
                        const isFocused = document.activeElement === el;
                        const sensitive = el.matches(sensitiveFields);
                        const value = sensitive ? '[redacted]' : el.value || '';
                        const textContent = sensitive ? '[redacted]' : (el.innerText || '').trim().substring(0, 100);

                        // Get parent context for better identification
                        const parentLabel = el.closest('label')?.innerText?.trim()?.substring(0, 60) || '';
                        const dataTestId = el.getAttribute('data-testid') || '';

                        visibleElements.push({
                            id: Number(elementId),
                            tag: tag,
                            type: type,
                            checked: el.matches('input[type=checkbox], input[type=radio]') ? el.checked : undefined,
                            role: role,
                            label,
                            disabled: el.matches(':disabled, [aria-disabled=true]') || undefined,
                            readOnly: el.readOnly || el.getAttribute('aria-readonly') === 'true' || undefined,
                            text: textContent,
                            value: value.substring(0, 100),
                            placeholder: placeholder,
                            ariaLabel: ariaLabel,
                            title: title,
                            name: name,
                            isEditable: isEditable,
                            isFocused: isFocused,
                            isContentEditable: el.isContentEditable,
                            parentLabel: parentLabel,
                            dataTestId: dataTestId,
                            // Bounding box for coordinate-based fallback
                            bounds: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
                        });
                    }
                });
                document.__aiosObservationDocument ??= sequence;
                return { elements: visibleElements, document: document.__aiosObservationDocument };
            }, { sensitiveFields: SENSITIVE_FIELDS, sequence: ++observationSequence });

            const interactive_elements = observation.elements;
            let screenshot_base64;
            let screenshot_token;
            const needsImage = includeScreenshot && (!afterAction || interactive_elements.length < 3 ||
                await page.evaluate(() => Array.from(document.querySelectorAll('canvas, video, iframe, [role="application"], img')).some(el => {
                    const box = el.getBoundingClientRect();
                    return box.width * box.height >= innerWidth * innerHeight * 0.2 &&
                        box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
                })));
            if (needsImage) {

                const capture = await this._captureForCoordinates(page);
                screenshot_token = capture.token;
                if (generation !== this.commandGeneration || this.controlMode !== 'agent' || page !== this.page) {
                    return { status: 'error', paused: true, error: 'Browser control changed during observation. Read a fresh view after resuming.' };
                }

                screenshot_base64 = capture.bytes;
            }
            const title = await page.title();
            if (generation !== this.commandGeneration || page !== this.page) {
                return { status: 'error', refresh_required: true, error: 'Browser changed during observation. Read a fresh view.' };
            }
            const viewData = {
                status: 'success',
                title,
                url: page.url(),
                _observation_document: [observation.document, generation],
                interactive_elements: interactive_elements,
                element_count: interactive_elements.length,
                editable_elements: interactive_elements.filter(e => e.isEditable).length,
                focused_element: interactive_elements.find(e => e.isFocused) || null
            };
            this.needsFreshView = false;
            if (screenshot_base64) {
                viewData.screenshot_base64 = screenshot_base64;
                viewData.screenshot_token = screenshot_token;
            }
            return viewData;
        } catch (error) {
            console.error("Error in getView:", error.message);
            return { status: 'error', error: `Failed to get page view: ${error.message}` };
        }
    }

    _emitResult(request_id, result) {
        const activity = request_id && this.activity.find(entry => entry.id === request_id);
        if (activity) {
            activity.elapsedMs = Math.max(0, Date.now() - activity.at);
            if (result.outcome) activity.outcome = result.outcome;
            if (result.verification) activity.verification = result.verification;
            activity.status = ['error', 'disconnected'].includes(result.status) ? 'failed' : 'completed';
        }
        this.eventEmitter.emit('browser-command-result', { request_id, result });
    }


}

module.exports = BrowserHandler;

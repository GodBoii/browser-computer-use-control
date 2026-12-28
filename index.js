'use strict';

const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BrowserHandler = require('./lib/browser-handler');
const BrowserSettings = require('./lib/browser-settings');
const { createBrowserResumePrompt } = require('./lib/browser-resume-prompt');
const { tools, parseCall } = require('./lib/tools');

function refused(error) {
    return { status: 'error', outcome: 'not_executed', error };
}

function createBrowser(options = {}) {
    const { profileDir, settings = {}, authorize, onPreview } = options;
    const temporary = profileDir === undefined;
    if (!temporary && (typeof profileDir !== 'string' || !path.isAbsolute(profileDir))) {
        throw new TypeError('profileDir must be an absolute directory path');
    }
    if (options.maskSelectors !== undefined && (!Array.isArray(options.maskSelectors) ||
        options.maskSelectors.some(value => typeof value !== 'string' || !value.trim()))) throw Error('Invalid mask selectors.');
    const directory = temporary ? fs.mkdtempSync(path.join(os.tmpdir(), 'browser-use-control-')) : profileDir;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    let preferences;
    try {
        preferences = new BrowserSettings(directory, settings.allowedDomains);
        preferences.update({ ...settings, keepSignedIn: !temporary });
    } catch (error) {
        if (temporary) fs.rmSync(directory, { recursive: true, force: true });
        throw error;
    }
    const events = new EventEmitter();
    const handler = new BrowserHandler(events, directory, preferences, {
        ...options,
        files: require('./lib/files').createFiles(options),
        authorize: async command => {
            if (authorize && await authorize({ ...command }) !== true) throw new Error('Host denied browser action.');
        }
    });
    if (onPreview) events.on('browser-preview', payload => {
        Promise.resolve().then(() => onPreview(payload)).catch(error => {
            console.warn('Browser preview listener failed:', error.name);
        });
    });

    const pending = new Map();
    events.on('browser-command-result', ({ request_id, result }) => {
        const entry = pending.get(request_id);
        if (entry) entry.result = result;
    });
    let closing;

    async function call(action, args = {}, { requestId = randomUUID(), messageId, conversationId } = {}) {
        if (recording) return refused('Stop the demonstration before resuming automation.');
        if (closing) return refused('Browser is closed.');
        const parsed = parseCall(action, args);
        if (!parsed?.success) return refused('Unknown browser action or invalid arguments.');
        if (typeof requestId !== 'string' || !requestId || pending.has(requestId)) {
            return refused('Invalid or in-flight request ID.');
        }
        const entry = {};
        pending.set(requestId, entry);
        try {
            await handler._enqueueCommand({
                action, ...parsed.data, request_id: requestId, message_id: messageId, conversation_id: conversationId
            });
            return entry.result ?? { status: 'error', outcome: 'unknown', error: 'No result received.' };
        } finally {
            pending.delete(requestId);
        }
    }

    async function shutdown() {
        handler.requestResume = null;
        handler.resumeRequest?.controller.abort();
        await handler.stopAutomation();
        if (temporary) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    }

    let recording = false;
    const api = {
        async demonstrate(name) {
            if (closing || recording || !handler.isConnected || handler.activeVisibility !== 'visible' ||
                handler.isProcessingCommand || handler.controlMode !== 'manual') {
                throw Error('Pause an idle visible session before recording.');
            }
            recording = true;
            try {
                const stop = await require('./lib/demonstration').demonstrate(handler.page, name);
                let result;
                return () => result ??= stop().finally(() => { recording = false; });
            } catch (error) { recording = false; throw error; }
        },
        call,
        start: () => call('status'),
        runtime: () => handler.getRuntime(),
        preview: owner => handler.getPreview(owner),
        pause: () => handler.pauseAutomation(),
        resume: () => closing || recording ? { success: false } : handler.resumeAutomation(),
        takeControl: () => closing || recording ? { success: false } : handler.takeControl(),
        restartVisible: () => closing || recording ? { success: false } : handler.restartBrowser({ visible: true }),
        close: () => closing ??= shutdown()
    };
    try {
        return require('./lib/sdk').instrument(api, options);
    } catch (error) {
        if (temporary) fs.rmSync(directory, { recursive: true, force: true });
        throw error;
    }
}

module.exports = {
    ...require('./lib/workspace'),
    ...require('./lib/storage'),
    ...require('./lib/automation'),
    ...require('./lib/workflow'), ...require('./lib/sessions'),
    vision: require('./lib/vision'),
    createMcpServer: require('./lib/mcp').createMcpServer, collect: require('./lib/data').collect, exportRows: require('./lib/data').exportRows, createBrowser, tools, createBrowserResumePrompt };

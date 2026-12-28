/// <reference types="node" />
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { ZodType } from 'zod';
import type { Buffer } from 'node:buffer';

export type Args = Record<string, unknown>;
export type Tool = { type: 'function'; function: { name: string; description: string; parameters: Args } };
export type Result = Args & { status: 'success'|'error'|'connected'|'disconnected'; error?: string; verification?: string;
    outcome?: string; screenshot_base64?: string; interactive_elements?: Args[]; rows?: Args[] };
export type Meta = { requestId?: string; messageId?: string; conversationId?: string };
export type Event = { action: string; requestId: string; index: number; at: number; type: 'start'|'finish'; elapsedMs?: number; status?: string };
type Maybe<T> = T | Promise<T>;
export type Options = {
    executablePath?: string; profileDir?: string; settings?: { visibility?: 'visible'|'background'|'headless'; typingSpeed?: 'fast'|'slow'|'instant';
    blockedDomains?: string[]; allowedDomains?: string[]; idleCloseMinutes?: number };
    maskSelectors?: string[]; actions?: string[]; readOnly?: boolean; limits?: { maxActions?: number; maxDurationMs?: number };
    onPreview?: (payload: Args) => void; onEvent?: (event: Event) => void;
    onDialog?: (dialog: { type: string; message: string; url: string; signal: AbortSignal }) => Maybe<{ accept: boolean; promptText?: string }>;
    authorize?: (command: Args & { action: string }) => Maybe<boolean>;
    plugins?: { name: string; description: string; schema: ZodType; run: (args: any, signal: AbortSignal) => unknown }[];
    uploads?: Record<string,string>; documents?: Record<string,string>; downloadDir?: string; onDownload?: (entry: Args) => void;
    screen?: unknown; requestResume?: (request: { signal: AbortSignal }) => Maybe<boolean>; resumeTimeoutMs?: number;
};
export interface Controller { call(action: string, args?: Args, meta?: Meta): Promise<Result> }
export interface Browser extends Controller {
    demonstrate(name: string): Promise<() => Promise<Workflow>>;
    start(): Promise<Result>; close(): Promise<void>; pause(): Args; resume(): Args; runtime(): Promise<Args>;
    takeControl(): Promise<Args>; restartVisible(): Promise<Args>; preview(owner: Args): Promise<Args|null>;
    tools(): Tool[]; trace(): Event[]; subscribe(listener: (event: Event) => void): () => boolean;
}
export function createBrowser(options?: Options): Browser;
export function tools(): Tool[];
export function createVault(directory: string, key: Buffer): {
    save(name: string, value: unknown, options?: {ttlMs?: number}): Promise<void>;
    load(name: string): Promise<unknown>;
    remove(name: string): Promise<void>;
};
export function exportExcel(rows: Args[]): Promise<Buffer>;
export function createWorkspace(name: string, config: {
    vault: ReturnType<typeof createVault>; options?: Options; ttlMs?: number; create?: (options: Options) => Browser
}): { open(): Promise<Browser>; checkpoint(): Promise<number>; close(options?: { persist?: boolean }): Promise<void> };
export function createMcpServer(browser: Browser): Server;
export function createBrowserResumePrompt(options: {dialog: unknown; getWindow: () => unknown}): (request: {signal: AbortSignal}) => Promise<boolean>;
export function collect(browser: Browser, query: Args, options?: { next?: Args; scroll?: boolean; pages?: number;
    wait?: (page: number, browser: Browser) => Maybe<void>; signal?: AbortSignal }): Promise<Args[]>;
export function exportRows(rows: Args[], format?: 'json'|'markdown'|'csv'): string;
export type Workflow = { version: 1; name: string; steps: { action: string; args?: Args; repeat?: number; approval?: boolean;
    when?: { variable: string; equals: string|boolean|number } }[] };
export type Checkpoint = { fingerprint: string; run: string; next: number; uncertain?: boolean };
export function recordWorkflow(browser: Browser, name: string): Controller & { snapshot(): Workflow };
export function planWorkflow(workflow: Workflow, variables?: Args): Workflow['steps'];
export function runWorkflow(browser: Controller, workflow: Workflow, options?: { variables?: Args; signal?: AbortSignal;
    verify?: (step: Workflow['steps'][number], result: Result, index: number) => Maybe<boolean>;
    checkpoint?: Checkpoint; onCheckpoint?: (checkpoint: Checkpoint) => Maybe<void>; computer?: Controller;
    approve?: (step: Workflow['steps'][number], index: number) => Maybe<boolean> }): Promise<{ status: string; checkpoint: Checkpoint; error?: string }>;
export function schedule(task: (signal: AbortSignal) => Maybe<void>, intervalMs: number, onError?: (error: unknown) => void): () => void;
export function monitor<T>(read: (signal: AbortSignal) => Maybe<T>, onChange: (value: T, last: T) => Maybe<void>,
    intervalMs: number, onError?: (error: unknown) => void): () => void;
export type Tab = { url: string; active: boolean };
export function snapshot(session: Browser): Promise<Tab[]>;
export function restore(session: Browser, tabs: Tab[]): Promise<void>;
type Task<T> = (session: Browser, signal: AbortSignal) => Maybe<T>;
type Job = { priority?: number; signal?: AbortSignal; options?: Options };
export function createPool(options?: { concurrency?: number; create?: (options: Options) => Browser }): {
    submit<T>(task: Task<T>, job?: Job): Promise<T>; parallel<T>(tasks: Task<T>[], job?: Job): Promise<T[]>;
    stats(): { queued: number; running: number; closed: boolean }; close(): Promise<void>;
};
type Box = { left: number; top: number; width: number; height: number };
type Control = { role: string; name: string; frame_url?: string; scope_role?: string; scope_name?: string };
export function composeWorkflow(name: string, ...parts: Workflow[]): Workflow;
export function exportWorkflow(input: Workflow): string;
export function act(browser: Browser, action: 'click_control'|'fill_control'|'inspect_control', alternatives: Control[], options?: { text?: string; expect?: Args }): Promise<Result>;
export function fillForm(browser: Browser, fields: { controls: Control[]; text: string }[], options?: { signal?: AbortSignal }): Promise<{status: string; completed: number; result?: Result}>;
export function observeChanges(browser: Browser, options?: {limit?: number}): () => Promise<{reset: boolean; url: string; truncated: boolean; changes: Args[]; removed: number[]}>;
export function locateText(browser: Browser, text: string, options?: {confidence?: number}): Promise<{matches: Box[]; token: string|null}>;
export function assertVisual(browser: Browser, expected: Buffer, options?: {bounds?: Box; tolerance?: number; maxRatio?: number}): Promise<{pixels: number; ratio: number; bounds: Box|null}>;
export function summarizeTrace(events: Event[]): {actions: number; failures: number; unconfirmed: number; p95Ms: number; totalMs: number};
type Capture = { image: Buffer; controls: Args[]; token: string|null };
export namespace vision {
    function capture(browser: Browser): Promise<Capture>;
    function visualMap(browser: Browser): Promise<Capture>;
    function region(image: Buffer, options?: Partial<Box> & { zoom?: number }): Promise<Buffer>;
    function compareScreenshots(a: Buffer, b: Buffer, tolerance?: number): Promise<{ pixels: number; ratio: number; bounds: Box|null }>;
    function ocr(image: Buffer): Promise<{ text: string; words: { text: string; bbox: Args; confidence: number }[] }>;
    function waitForVisualChange(browser: Browser, options?: {timeoutMs?: number; minRatio?: number; signal?: AbortSignal}): Promise<{ image: Buffer; bounds: Box; pixels: number; ratio: number }>;
    function diffControls(previous: Args[], current: Args[]): {changes: Args[]; removed: number[]};
}

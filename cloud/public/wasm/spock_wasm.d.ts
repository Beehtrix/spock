/* tslint:disable */
/* eslint-disable */

export function __wbg_reset_state(): void;

/**
 * Checks a model of `source`, a `.spock` file's text, and returns the report
 * `spock check --json` prints. `options` is a JSON object of [`CheckOptions`], camel-cased:
 * `{"model": "small", "maxDistinct": 100000, "text": true}`. Throws a `SpockError` if
 * `options` isn't one, or either isn't a string.
 */
export function check(source: string, options: string): string;

/**
 * Format a complete source file with the same comment-preserving formatter as `spock fmt`.
 * No model, imports or state-space exploration is needed. Invalid syntax is a SpockError;
 * the caller keeps its original text.
 */
export function format(source: string): string;

/**
 * Run `spock lint` on a model of `source`, returning JSON with `{ ok, version, spec, model, lints }`
 * or `{ ok: false, diagnostics, text }` if the spec does not parse or type-check.
 */
export function lint(source: string, options: string): string;

/**
 * Checks `trace`, a trace of a system's run as `spock trace` reads one (JSON lines, or a
 * behavior as `--json` prints one), against a model of `source` (RFD0008), and returns the
 * report `spock trace --json` prints. `options` is a JSON object of [`TraceOptions`],
 * camel-cased. Throws a `SpockError` if `options` isn't one, or any of the three isn't a
 * string.
 */
export function trace(source: string, trace: string, options: string): string;

/**
 * Parse and type-check `source` without exploring its state space. Returns JSON with
 * `{ ok, models, model, diagnostics, text? }`. Fast enough for live editor validation.
 */
export function validate(source: string, options: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly check: (a: any, b: any) => [number, number, number, number];
    readonly format: (a: any) => [number, number, number, number];
    readonly lint: (a: any, b: any) => [number, number, number, number];
    readonly trace: (a: any, b: any, c: any) => [number, number, number, number];
    readonly validate: (a: any, b: any) => [number, number, number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

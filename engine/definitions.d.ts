import { type Items } from './layout.ts';
export declare const CONTRACT = 1;
export declare const MANIFEST = "parallel_pegasus.source.json";
export type Command = string[];
export type WorkerType = {
    takes: Record<string, number>;
    needs?: string[];
    low_priority?: boolean;
    command?: Command;
    linger_s?: number;
};
export type PrepareStep = {
    name: string;
    command: Command;
    timeout_s: number;
};
export type Folder = 'in' | 'pending' | 'running' | 'error' | 'done' | 'run';
export type Manifest = {
    contract: number;
    id: string;
    name: string;
    folders: Record<Exclude<Folder, 'done'>, string> & {
        done?: string;
    };
    job_kinds: string;
    task_types: string;
    intake: {
        command: Command;
        timeout_s: number;
    };
    task: {
        command: Command;
        env?: Record<string, string>;
    };
    worker_types?: Record<string, WorkerType>;
    counters?: Record<string, number>;
    prepare?: PrepareStep[];
    checks?: string;
    default_priority: number;
    on_failed_task?: 'stop' | 'finish_what_can';
};
export type TaskType = {
    worker?: string;
    command?: Command;
    takes?: Record<string, number>;
    needs?: string[];
    share?: number;
    timeout_s: number;
    retries: number;
    low_priority?: boolean;
    exclusive?: boolean;
    priority_adjust?: number;
    disk_gb?: number;
    doc?: string;
};
export type Part = {
    name: string;
    type: string;
    [field: string]: unknown;
};
export type ImpliedJob = {
    source: string;
    name: string;
    kind: string;
    priority?: number;
    memo?: string | null;
    settings?: Record<string, unknown>;
    carried?: Record<string, unknown>;
    parts?: Part[];
    items: Items;
    task_types: Record<string, TaskType>;
    run_by?: {
        manifest: string;
        hash: string;
    };
};
export type Machine = {
    resources: Record<string, number>;
    allowances: Record<string, boolean>;
};
export type Source = {
    id: string;
    key: string;
    submitted: boolean;
    root: string;
    manifest: Manifest;
    folders: Record<Exclude<Folder, 'done'>, string> & {
        done: string | null;
    };
    checks: string | null;
    counters: Record<string, number>;
    workerTypes: Record<string, WorkerType>;
};
export declare const isObject: (v: unknown) => v is Record<string, unknown>;
export declare const isAmount: (v: unknown) => v is number;
export declare const NAME_RE: RegExp;
export declare const workerOf: (t: TaskType) => string;
export declare const isKeptOpen: (s: Pick<Source, "workerTypes">, t: TaskType | undefined) => boolean;
export declare function takesOf(s: Pick<Source, 'workerTypes'>, t: TaskType): Record<string, number>;
export declare const needsOf: (s: Pick<Source, "workerTypes">, t: TaskType) => string[];
export declare function fill(text: string, values: Record<string, string>): string;
export declare function fillCommand(source: Pick<Source, 'root'>, command: Command, values: Record<string, string>): Command;
export declare function fillEnv(source: Source, values: Record<string, string>): Record<string, string>;
type Named = {
    id: string;
    registered: boolean;
};
export declare function loadSource(path: string, machine: Machine, as?: Named): Source;
export declare function definitionsStamp(path: string): string;
export declare function peekSource(path: string, as?: Named): Source | null;
export declare function runBy(s: Source): NonNullable<ImpliedJob['run_by']>;
export declare function checkImplied(source: Source, name: string, j: unknown, machine: Machine): string[];
export {};

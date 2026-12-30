import type { Part } from './definitions.ts';
export type Dep = {
    task: string;
    item: string;
    result: Record<string, unknown>;
    fan_in?: string;
};
export type TaskInput = {
    source: string;
    job: string;
    job_dir: string;
    kind: string;
    task: string;
    scope: string;
    item: string;
    type: string;
    part: Part | null;
    entry: unknown;
    entry_index: number | null;
    params: Record<string, unknown>;
    settings: Record<string, unknown>;
    carried: Record<string, unknown>;
    cancelled_parts: string[];
    deps: Dep[];
};
export type StoredInput = Omit<TaskInput, 'job_dir'>;
export type Task = TaskInput & {
    try: number;
    folders: {
        source: string;
        work: string;
        try: string;
        scratch: string;
    };
};
export type Result = {
    ok: true;
    list?: unknown[];
    [k: string]: unknown;
} | {
    ok: false;
    error: string;
    fix?: string | null;
    bad_input?: boolean;
};
export type FanInLine = {
    i: number;
    entry: unknown;
    result: Record<string, unknown>;
    runner: string;
    try: number;
    sent: string;
    ended: string;
    busy_ms: number;
};
export type RunnerIn = {
    type: 'job';
    key: string;
    input: TaskInput;
    priority: number;
} | {
    type: 'task';
    seq: number;
    key: string;
    i: number;
    try: number;
    entry: unknown;
} | {
    type: 'forget';
    key: string;
};
export type RunnerOut = {
    seq: number;
    ok: boolean;
    result?: Record<string, unknown>;
    error?: string;
    fix?: string | null;
    bad_input?: boolean;
};
export declare class BadInput extends Error {
    fix: string | null;
    constructor(message: string, fix?: string | null);
}
type Answer = Record<string, unknown> | void;
export declare function runTask(body: (task: Task) => Promise<Answer> | Answer, taskFile?: string | undefined): Promise<void>;
export declare function readFanIn(task: Task, dep: Dep): FanInLine[];
export type RunnerJob = {
    key: string;
    input: TaskInput;
    kept: Record<string, unknown>;
};
export type RunnerBody<Kit> = {
    open: () => Promise<Kit> | Kit;
    job?: (job: RunnerJob, kit: Kit) => Promise<void> | void;
    task: (job: RunnerJob, entry: unknown, at: {
        i: number;
        try: number;
    }, kit: Kit) => Promise<Answer> | Answer;
    close?: (kit: Kit) => Promise<void> | void;
};
export declare function runRunner<Kit>(o: RunnerBody<Kit>): Promise<void>;
export {};

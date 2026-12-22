import type { Outcome } from './jobs.ts';
import type { RunnerIn, RunnerOut } from './task.ts';
type Start = {
    command: string[];
    cwd: string;
    env: Record<string, string>;
    low_priority: boolean;
    log: string;
};
export type Message = {
    seq: number;
} & (({
    kind: 'task';
    try_dir: string;
    timeout_ms: number;
} & Start) | ({
    kind: 'runner';
} & Start) | {
    kind: 'lines';
    lines: RunnerIn[];
} | {
    kind: 'end';
} | {
    kind: 'stop';
});
export type RunnerAnswer = {
    answer: RunnerOut;
    ended: string;
};
export type Reply = {
    kind: 'task';
    seq: number;
    outcome: Outcome;
    error: string | null;
    fix: string | null;
} | {
    kind: 'answers';
    n: number;
    answers: RunnerAnswer[];
} | {
    kind: 'runner_over';
    seq: number;
    asked: boolean;
    code: number | null;
};
export type WorkerBeat = {
    pid: number;
    at: string;
    child_pid: number | null;
};
export {};

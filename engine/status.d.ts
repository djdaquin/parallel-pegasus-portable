import { type EngineBeat, type Steering, type WorkerView } from './control.ts';
import { type Source, type WorkerType } from './definitions.ts';
import { type JobPlace, type TaskFile, type TaskState } from './jobs.ts';
import { type Run } from './layout.ts';
export type JobShown = JobPlace | 'stopping' | 'stopped' | 'cancelling' | 'cancelled';
export type JobStatus = {
    source: string;
    name: string;
    kind: string;
    memo: string | null;
    state: JobShown;
    taken_in: string;
    priority: number;
    own_priority: number;
    came_with: number | null;
    tasks: Record<TaskState | 'to_come', number>;
    time_left_s: number | null;
    waits_for: string | null;
    cancelled_parts: string[];
};
export type Status = {
    engine: {
        up: boolean;
        pid: number | null;
        heartbeat: string | null;
    };
    queue: {
        on: boolean;
        preset: string | null;
        preset_changed: boolean;
        state: 'running' | 'off' | 'stopping' | 'restarting' | 'down';
        waiting_on: string[];
        asked: number;
    };
    presets: Presets;
    resources: EngineBeat['resources'];
    allowances: Record<string, boolean>;
    sources: (EngineBeat['sources'][number] & {
        label: string;
        in: number;
        jobs: Record<JobShown, number>;
        checks: number;
    })[];
    jobs: JobStatus[];
    refused: {
        source: string;
        name: string;
        at: string;
        error: string;
    }[];
    workers: WorkerView[];
};
export type Presets = Record<string, {
    limits: Record<string, number>;
    allowances: Record<string, boolean>;
    on: boolean | null;
}>;
export type Engines = {
    run: string;
    steering: Steering;
    totals: Record<string, number>;
    presets: Presets;
    deadAfterMs: number;
};
export type JobDetail = JobStatus & {
    layout: Pick<Run, 'key' | 'kind' | 'after' | 'start' | 'source' | 'parent' | 'count'>[];
    error: string | null;
    task_list: (TaskFile & {
        state: TaskState;
        log: string | null;
    })[];
};
export type Definitions = {
    id: string;
    name: string;
    path: string;
    default_priority: number;
    counters: Record<string, number>;
    prepare: string[];
    kinds: string[];
    worker_types: (Pick<WorkerType, 'takes'> & {
        name: string;
        needs: string[];
        kept_open: boolean;
    })[];
    task_types: {
        name: string;
        doc: string | null;
        worker: string;
        takes: Record<string, number>;
        needs: string[];
        share: number | null;
        timeout_s: number;
        retries: number;
        exclusive: boolean;
        priority_adjust: number;
        disk_gb: number | null;
    }[];
};
export declare function readDefinitions(s: Source): Definitions;
export declare function readStatus({ run, steering, totals, presets, deadAfterMs }: Engines, only?: string): Status;
export declare function readJob(s: Source, offset: number, name: string): JobDetail | null;
export declare function readLog(run: string): string[];
export declare function statusText(s: Status): string;

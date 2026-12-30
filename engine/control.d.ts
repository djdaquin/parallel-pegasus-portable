export declare const runFiles: (run: string) => {
    beat: string;
    log: string;
    state: string;
    stop: string;
    workers: string;
    runners: string;
};
export declare const cancelFolder: (sourceRun: string) => string;
export declare const RESTART_CODE = 75;
export declare const TAKES_IN = "takes_in_new_jobs";
export type SourceRef = {
    id: string;
    project: string;
    registered: boolean;
    path: string;
    priority_offset: number;
    on: boolean;
};
export type Submission = {
    id: string;
    source: string;
    name: string;
    file: string;
    priority?: number;
};
export type Answer = {
    source: string;
    priority: number;
    ahead: number;
} | {
    refused: string[];
};
export type Steering = {
    on: boolean;
    preset: string | null;
    preset_changed: boolean;
    limits: Record<string, number>;
    allowances: Record<string, boolean>;
    sources: SourceRef[];
    submissions: Submission[];
};
export declare const findSource: (sources: SourceRef[], name: string) => SourceRef | undefined;
export declare function offFor(beat: Pick<EngineBeat, 'on' | 'sources'> | null, source: string, stopped: boolean): string | null;
export type WorkerView = {
    id: string;
    pid: number;
    task: {
        source: string;
        job: string;
        task: string;
        try: number;
        since: string;
    } | null;
    runner: {
        source: string;
        type: string;
        since: string;
        holding: number;
        draining: boolean;
    } | null;
};
export type EngineBeat = {
    pid: number;
    at: string;
    stopping: boolean;
    restarting: boolean;
    stopped: boolean;
    on: boolean;
    preset: string | null;
    preset_changed: boolean;
    resources: Record<string, {
        total: number;
        limit: number;
        used: number;
        open_ended: boolean;
    }>;
    allowances: Record<string, boolean>;
    sources: (SourceRef & {
        name: string;
        preparing: string | null;
        held: string | null;
        counters: Record<string, {
            size: number;
            used: number;
        }>;
    })[];
    waiting: {
        source: string;
        job: string;
        task: string;
        for: string;
    }[];
    workers: WorkerView[];
};
export declare function lockHolder(sourceRun: string, deadAfterMs: number): string | null;
export declare function lockedFrom(sourceRun: string): string | null;
export declare function acquireLock(sourceRun: string, engineRun: string, deadAfterMs: number): void;
export declare function releaseLock(sourceRun: string): void;
export declare function requestStop(run: string, restart?: boolean): void;

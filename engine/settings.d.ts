export type Scheduler = {
    tick_ms: number;
    heartbeat_ms: number;
    worker_dead_after_ms: number;
    engine_dead_after_ms: number;
    worker_idle_ms: number;
    intake_settle_ms: number;
    timeout_grace_ms: number;
    flush_ms: number;
    ready_low: number;
    ready_high: number;
    min_free_gb: number;
    checks_priority: number;
    keep_awake: boolean;
};
export type Settings = {
    resources: Record<string, number>;
    allowances: Record<string, boolean>;
    scheduler: Scheduler;
};
export declare const openEnded: (resource: string) => boolean;
export type SettingsInput = {
    resources?: Record<string, number>;
    allowances?: Record<string, boolean>;
    scheduler?: Partial<Scheduler>;
};
export declare const privateSettings: (...over: SettingsInput[]) => Settings;
export declare function settingsFrom(machine: Pick<Settings, 'resources' | 'allowances'>, ...over: SettingsInput[]): Settings;

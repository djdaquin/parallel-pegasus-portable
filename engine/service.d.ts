import type { Steering } from './control.ts';
import { type Source } from './definitions.ts';
import type { Engine } from './engine.ts';
import { type Settings } from './settings.ts';
import type { Presets } from './status.ts';
type Preset = {
    limits?: Record<string, number>;
    allowances?: Record<string, boolean>;
    on?: boolean;
};
type SourceEntry = {
    path: string;
    priority_offset: number;
};
export type Config = {
    settings: Settings;
    presets: Record<string, Preset>;
    sources: Record<string, SourceEntry>;
};
export type Request = {
    do: 'preset';
    name: string;
} | {
    do: 'limit';
    resource: string;
    amount: number;
} | {
    do: 'allow';
    allowance: string;
    on: boolean;
} | {
    do: 'queue';
    on: boolean;
} | {
    do: 'source';
    id: string;
    on: boolean;
} | {
    do: 'retry';
    id: string;
    job: string;
};
export declare const homeFiles: (home: string) => {
    shared: string;
    local: string;
    run: string;
    controls: string;
    requests: string;
};
export declare function readConfig(home: string): Config;
export declare function register(home: string, path: string, offset: number | undefined): Source;
export declare function unregister(home: string, id: string): void;
export declare function checkRequest(r: Request, c: Config): string | null;
export declare function sendRequest(home: string, r: Request): void;
export declare class Service {
    readonly home: string;
    readonly settings: Settings;
    private config;
    private controls;
    private seen;
    private now;
    constructor(home: string);
    steer: (engine: Engine) => Steering;
    steering(): Steering;
    presets(): Presets;
    private limitsOf;
    private configStamp;
    private rereadConfig;
    private doRequests;
    private apply;
    get run(): string;
}
export {};

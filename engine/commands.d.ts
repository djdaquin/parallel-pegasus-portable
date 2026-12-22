import { type Command, type Source } from './definitions.ts';
export type Ran = {
    ok: boolean;
    reason: string;
    lines: string[];
};
export type Running = {
    done: Promise<Ran>;
    kill: () => void;
};
export declare function runCommand(source: Source, command: Command, values: Record<string, string>, timeout_s: number, onLine?: (line: string) => void): Running;

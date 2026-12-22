import { type Running } from './commands.ts';
import { type Machine, type Source } from './definitions.ts';
type Log = (line: string) => void;
export declare function waitingIn(s: Source): string[];
export declare function nextIn(s: Source, settleMs: number): string | null;
export declare const anyIn: (s: Source) => boolean;
export declare function undoPartials(s: Source): void;
export declare function takeIn(s: Source, path: string, machine: Machine, log: Log): Running | null;
export {};

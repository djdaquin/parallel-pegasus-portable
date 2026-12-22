import { type SpawnOptions } from 'node:child_process';
export declare const hostName: () => string;
export declare function isAlive(pid: number): boolean;
export declare function setLowPriority(pid: number): void;
export declare function treeSpawnOptions(): SpawnOptions;
export declare function killTree(pid: number): void;
export declare function findProgram(name: string, root: string): string | null;
export declare function keepAwake(): () => void;
export declare function addLogonTask(name: string, [program, ...args]: string[], cwd: string): void;

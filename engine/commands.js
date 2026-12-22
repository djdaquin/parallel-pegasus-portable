// Runs one of a source's own commands (its intake, a prepare step) to its end, with a time limit.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fillCommand, fillEnv } from "./definitions.js";
import { killTree, treeSpawnOptions } from "./platform.js";
const KEEP_LINES = 40;
export function runCommand(source, command, values, timeout_s, onLine = () => { }) {
    let pid;
    const done = new Promise((resolve) => {
        const lines = [];
        let late = false;
        const all = { source: source.root, ...values };
        const [program, ...args] = fillCommand(source, command, all);
        const child = spawn(program, args, { ...treeSpawnOptions(), cwd: source.root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...fillEnv(source, all) } });
        pid = child.pid;
        const timer = setTimeout(() => { late = true; if (pid)
            killTree(pid); }, timeout_s * 1000);
        for (const out of [child.stdout, child.stderr])
            createInterface({ input: out }).on('line', (l) => {
                if (l.trim() && lines.push(l) > KEEP_LINES)
                    lines.shift();
                onLine(l);
            });
        const end = (ok, reason) => { clearTimeout(timer); resolve({ ok, reason, lines }); };
        child.on('error', (e) => end(false, e.message));
        child.on('close', (code) => end(!late && code === 0, late ? `still running after ${timeout_s} s` : lines.at(-1) ?? `exit code ${code}`));
    });
    return { done, kill: () => { if (pid)
            killTree(pid); } };
}

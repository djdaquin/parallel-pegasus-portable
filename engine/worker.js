// A worker: runs the tasks the engine hands it, one at a time, or keeps one runner open. It knows nothing of sources:
// each message says which command to start, where, and with what environment.
// It talks to the engine only through files in its own folder: it reads and removes inbox/<seq>.json, writes
// outbox/<seq>.json when a task or runner ends, and heartbeat.json every heartbeat. A task's output goes to its try's
// log.txt. A runner's answers are gathered and written every flush as outbox/answers-<n>.json.
//
// Usage (the engine starts it): node worker.ts --dir <its folder> --engine-pid <pid> --heartbeat-ms <ms> --flush-ms <ms>
import { spawn } from 'node:child_process';
import { closeSync, openSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { appendLine, ensureDir, listDir, readJson, tryReadJson, writeJson } from "./files.js";
import { isAlive, killTree, setLowPriority, treeSpawnOptions } from "./platform.js";
if (import.meta.main) {
    const { values } = parseArgs({ options: { dir: { type: 'string' }, 'engine-pid': { type: 'string' }, 'heartbeat-ms': { type: 'string' }, 'flush-ms': { type: 'string' } } });
    main(values.dir, Number(values['engine-pid']), Number(values['heartbeat-ms']), Number(values['flush-ms']));
}
function main(dir, enginePid, heartbeatMs, flushMs) {
    const inbox = join(dir, 'inbox');
    const outbox = join(dir, 'outbox');
    ensureDir(inbox);
    ensureDir(outbox);
    ensureDir(join(dir, 'scratch'));
    const log = (msg) => appendLine(join(dir, 'worker.log'), `${new Date().toISOString()} ${msg}`);
    let task = null;
    let runner = null;
    let answers = [];
    let flushed = 0;
    let stopping = false;
    const beat = () => writeJson(join(dir, 'heartbeat.json'), { pid: process.pid, at: new Date().toISOString(), child_pid: (task ?? runner?.child)?.pid ?? null });
    const flush = () => {
        if (!answers.length)
            return;
        const n = ++flushed;
        writeJson(join(outbox, `answers-${n}.json`), { kind: 'answers', n, answers });
        answers = [];
    };
    const shutdown = (code) => {
        if (task?.pid)
            killTree(task.pid);
        if (runner?.child.pid)
            killTree(runner.child.pid);
        process.exit(code);
    };
    const start = (m, piped) => {
        ensureDir(dirname(m.log));
        const fd = openSync(m.log, 'a');
        try {
            const child = spawn(m.command[0], m.command.slice(1), {
                ...treeSpawnOptions(), cwd: m.cwd, env: { ...process.env, ...m.env }, stdio: piped ? ['pipe', 'pipe', fd] : ['ignore', fd, fd],
            });
            if (m.low_priority && child.pid)
                setLowPriority(child.pid);
            return child;
        }
        finally {
            closeSync(fd);
        }
    };
    const runTask = (m) => {
        let over = false;
        let late = false;
        const finish = (outcome, error, fix) => {
            if (over)
                return;
            over = true;
            clearTimeout(timer);
            writeJson(join(outbox, `${m.seq}.json`), { kind: 'task', seq: m.seq, outcome, error, fix });
            task = null;
            beat();
        };
        const child = start(m, false);
        task = child;
        const timer = setTimeout(() => { late = true; if (child.pid)
            killTree(child.pid); }, m.timeout_ms);
        child.on('error', (e) => finish('failed', `couldn't start the task: ${e.message}`, null));
        child.on('exit', (code) => {
            if (late)
                return finish('timeout', `timed out after ${m.timeout_ms / 1000} s`, null);
            const r = tryReadJson(join(m.try_dir, 'result.json'), null);
            if (r?.ok === true)
                return finish('done', null, null);
            if (r?.ok === false)
                return finish(r.bad_input ? 'bad_input' : 'failed', r.error ?? 'failed', r.fix ?? null);
            finish('failed', `the task ended (code ${code}) without a result`, null);
        });
        beat();
    };
    const startRunner = (m) => {
        const child = start(m, true);
        const me = { child, asked: false };
        runner = me;
        child.stdin.on('error', (e) => log(`the runner's input: ${e.message}`));
        createInterface({ input: child.stdout }).on('line', (line) => {
            let answer = null;
            try {
                answer = JSON.parse(line);
            }
            catch { /* below */ }
            if (typeof answer?.seq !== 'number') {
                log(`not an answer: ${line.slice(0, 200)}`);
                return;
            }
            answers.push({ answer, ended: new Date().toISOString() });
        });
        child.on('error', (e) => log(`the runner couldn't start: ${e.message}`));
        // 'close' comes once its output is read to the end, so every answer is written before its end is.
        child.on('close', (code) => {
            flush();
            writeJson(join(outbox, `${m.seq}.json`), { kind: 'runner_over', seq: m.seq, asked: me.asked, code });
            runner = null;
            beat();
        });
        beat();
    };
    const endRunner = () => { if (runner && !runner.asked) {
        runner.asked = true;
        runner.child.stdin.end();
    } };
    const poll = () => {
        if (!isAlive(enginePid)) {
            log('the engine is gone: stopping');
            shutdown(1);
        }
        if (task)
            return;
        if (stopping) {
            if (!runner)
                shutdown(0);
            return;
        }
        const seqs = listDir(inbox).filter((n) => /^\d+\.json$/.test(n)).map((n) => parseInt(n, 10)).sort((a, b) => a - b);
        for (const seq of seqs) {
            const file = join(inbox, `${seq}.json`);
            const m = readJson(file);
            rmSync(file, { force: true });
            if (m.kind === 'stop') {
                stopping = true;
                endRunner();
                return;
            }
            if (m.kind === 'end')
                endRunner();
            else if (m.kind === 'lines') {
                for (const l of m.lines)
                    runner?.child.stdin.write(JSON.stringify(l) + '\n');
            }
            else if (m.kind === 'runner')
                startRunner(m);
            else {
                runTask(m);
                return;
            }
        }
    };
    process.on('SIGINT', () => shutdown(130));
    process.on('SIGTERM', () => shutdown(143));
    beat();
    setInterval(beat, heartbeatMs);
    setInterval(poll, Math.min(100, heartbeatMs));
    setInterval(flush, flushMs);
}

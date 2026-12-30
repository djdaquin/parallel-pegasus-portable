// The task contract from the task's side, and the helpers for Node scripts: what a task is given, what it answers, and
// a runner's line protocol. A source's launcher or task script imports this as `parallel-pegasus/task`.
//
// A task's process is started by the source's task command and ends by writing result.json in its try folder, last:
//   { ok: true, list?: [...], ...anything }        done; `list` feeds a fan-out's for_each
//   { ok: false, error, fix?, bad_input?: true }   failed; bad_input fails the task at once, without retries
//
// A kept-open worker's process (a runner) is started once, by its worker type's command, from the source's root. It
// reads one RunnerIn per line on its standard input and answers each task with one RunnerOut line on its standard
// output; its log is its standard error. When its input closes it answers what it holds and exits. It runs the highest
// priority task it holds next, then the one that came first: the engine counts on that order to tell which one a lost
// runner was running.
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { readJson, readJsonLines, writeJson } from "./files.js";
// Thrown for input that can never work: the task fails at once and is not retried.
export class BadInput extends Error {
    fix;
    constructor(message, fix = null) {
        super(message);
        this.fix = fix;
    }
}
const failure = (e) => ({
    ok: false,
    error: e instanceof Error ? e.message : String(e),
    ...(e instanceof BadInput ? { bad_input: true, fix: e.fix } : {}),
});
// Runs a task script's body on the task file (by default its first argument) and writes the result from what it
// returns or throws.
export async function runTask(body, taskFile = process.argv[2]) {
    if (!taskFile)
        throw new Error('no task file given');
    const task = readJson(taskFile);
    let result;
    try {
        result = { ...((await body(task)) ?? {}), ok: true };
    }
    catch (e) {
        console.error(e);
        result = failure(e);
        process.exitCode = 1;
    }
    writeJson(join(task.folders.try, 'result.json'), result);
}
// A runner fan-out's lines, from a dep's fan_in, in entry order.
export function readFanIn(task, dep) {
    if (!dep.fan_in)
        throw new Error(`${dep.task} is not a runner fan-out`);
    return readJsonLines(join(task.folders.work, dep.fan_in)).sort((a, b) => a.i - b.i);
}
// Runs a runner: opens its kit, runs the tasks it is sent one at a time, and closes the kit once its input has closed
// and every task is answered. A crash ends the process, and the engine puts back what it held.
export async function runRunner(o) {
    console.log = console.error; // standard output carries only answers
    const jobs = new Map();
    const held = []; // in the order they came
    let closed = false;
    let wake = () => { };
    const lines = createInterface({ input: process.stdin });
    lines.on('line', (line) => {
        if (!line.trim())
            return;
        const msg = JSON.parse(line);
        if (msg.type === 'job')
            jobs.set(msg.key, { about: jobs.get(msg.key)?.about ?? { job: { key: msg.key, input: msg.input, kept: {} }, ready: false }, priority: msg.priority });
        else if (msg.type === 'forget')
            jobs.delete(msg.key); // a task still held keeps its own reference
        else
            held.push({ msg, known: jobs.get(msg.key) });
        wake();
    });
    lines.once('close', () => { closed = true; wake(); });
    const kit = await o.open();
    const run = async ({ msg, known }) => {
        console.error(`${new Date().toISOString()} starting task ${msg.i} of ${msg.key} (try ${msg.try})`);
        try {
            if (!known)
                throw new Error(`nothing was sent about ${msg.key} before its task ${msg.i}`);
            const { about } = known;
            if (!about.ready) {
                await o.job?.(about.job, kit);
                about.ready = true;
            } // a failed one is tried again by the next task
            return { seq: msg.seq, ok: true, result: (await o.task(about.job, msg.entry, { i: msg.i, try: msg.try }, kit)) ?? {} };
        }
        catch (e) {
            console.error(e);
            return { seq: msg.seq, ...failure(e) };
        }
    };
    for (;;) {
        await new Promise((r) => setImmediate(r)); // reads what has come before picking
        if (held.length) {
            let next = 0;
            held.forEach((t, n) => { if ((t.known?.priority ?? 0) > (held[next].known?.priority ?? 0))
                next = n; });
            process.stdout.write(JSON.stringify(await run(held.splice(next, 1)[0])) + '\n');
        }
        else if (closed)
            break;
        else
            await new Promise((r) => { wake = r; });
    }
    await o.close?.(kit);
}

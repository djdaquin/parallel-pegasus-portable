// A running job in memory: its tasks, its layout as expanded so far, and every write to its folder but intake's. It
// turns the layout into task files as what each run waits for gets done, a runner fan-out's a few hundred at a time,
// and records each try's end. What runs when is the engine's business (engine.ts).
import { appendFileSync, closeSync, cpSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isAmount, isKeptOpen, isObject, runBy } from "./definitions.js";
import { appendLine, ensureDir, listDir, readJson, tryReadJson, writeJson, writeText } from "./files.js";
import { fanInFile, impliedFile, jobPriority, readRolledUp, stateFile, taskDir, taskFile, TASK_STATES, tryDir, workDir, } from "./jobs.js";
import { layOut } from "./layout.js";
// When a crash left a task file in two state folders, the furthest state wins.
const RANK = { pending: 0, running: 1, failed: 2, done: 3 };
const now = () => new Date().toISOString();
export class JobRun {
    source;
    name;
    dir;
    implied;
    offset; // its source's priority_offset
    state;
    tasks = new Map();
    pending = new Set();
    fanOuts = new Map();
    failed = false;
    stopped = false; // stopped while tasks of it ran: the engine lets go of it once they have ended
    cancelled = false; // the engine ends what runs of it, then moves it to error. It is stopped too: nothing starts
    problem = null; // what stops the job itself, rather than a task of it
    unrolled = new Set(); // done, still with a file in tasks/done/
    complete = false;
    changed = true; // something finished since the layout was last gone through
    log;
    // Reads a job's folder. A task left running by an engine that stopped goes back to pending, its try not counted.
    constructor(source, name, dir, offset, log) {
        this.source = source;
        this.name = name;
        this.dir = dir;
        this.log = (l) => log(`${this.key}: ${l}`);
        this.implied = readJson(impliedFile(dir));
        this.offset = offset;
        this.state = readJson(stateFile(dir));
        for (const t of readRolledUp(dir))
            this.tasks.set(t.id, { state: 'done', file: t });
        for (const s of TASK_STATES) {
            for (const f of listDir(taskDir(dir, s))) {
                const t = readJson(join(taskDir(dir, s), f));
                if (this.state.cancelled_parts?.includes(t.scope)) {
                    rmSync(taskFile(dir, s, t.id), { force: true });
                    continue;
                }
                const have = this.tasks.get(t.id);
                if (have && RANK[have.state] >= RANK[s]) {
                    rmSync(taskFile(dir, s, t.id), { force: true });
                    continue;
                }
                if (have)
                    rmSync(taskFile(dir, have.state, t.id), { force: true });
                this.tasks.set(t.id, { state: s, file: t });
                if (s === 'done')
                    this.unrolled.add(t.id);
            }
        }
        for (const [id, e] of this.tasks) {
            if (e.state === 'pending')
                this.pending.add(id);
            if (e.state !== 'running')
                continue;
            const t = e.file;
            this.setTask(e, 'pending', { ...t, worker: null, started: null, history: [...t.history, { try: t.try, worker: t.worker ?? '', started: t.started ?? '', ended: now(), outcome: 'interrupted', error: 'the engine stopped during this try', counted: false }] });
        }
        for (const [key, rs] of Object.entries(this.state.runs))
            if (rs.kind === 'runner')
                this.fanOuts.set(key, this.loadFanOut(key, rs));
        this.failed = [...this.tasks.values()].some((e) => e.state === 'failed');
    }
    // Its place in the one order.
    get priority() { return jobPriority(this.source, this.offset, this.implied, this.state); }
    priorityOf(id) { return this.priority + (this.typeOf(id).priority_adjust ?? 0); }
    get key() { return `${this.source.key}/${this.name}`; }
    // Whether more of it may start, a stop aside: after a task failed for good, only when its source finishes what can.
    get goesOn() { return !this.problem && (!this.failed || this.source.manifest.on_failed_task === 'finish_what_can'); }
    // Failed, with nothing left to start.
    get over() { return this.failed && !(this.goesOn && this.pending.size > 0); }
    // Its own priority from now on, before its source's offset.
    setPriority(priority) {
        this.state.priority = priority;
        this.saveState();
    }
    // Its source may have changed since the job was taken in, or last went on.
    noteRunBy() {
        const by = runBy(this.source);
        if (JSON.stringify(by) === JSON.stringify(this.implied.run_by))
            return;
        this.implied = { ...this.implied, run_by: by };
        writeJson(impliedFile(this.dir), this.implied);
    }
    typeOf(id) { return this.implied.task_types[this.tasks.get(id).file.type]; }
    // A runner fan-out from its files. A crash mid-append leaves a torn last line: it is ended, so the next one starts
    // clean, and its task runs again. A task whose line was written but whose file didn't move is done.
    loadFanOut(key, rs) {
        const file = fanInFile(this.dir, key, 'jsonl');
        const done = new Set();
        if (existsSync(file)) {
            const text = readFileSync(file, 'utf8');
            if (text.length && !text.endsWith('\n'))
                appendFileSync(file, '\n');
            for (const l of text.split('\n'))
                if (l.trim())
                    try {
                        done.add(JSON.parse(l).i);
                    }
                    catch { /* torn */ }
        }
        const entries = readJson(fanInFile(this.dir, key, 'entries.json'));
        const input = readJson(fanInFile(this.dir, key, 'input.json'));
        const fo = { key, item: input.item, type: rs.type ?? input.type, entries, input, width: Math.max(3, String(entries.length).length), next: 0, done, open: new Set(), ready: rs.expanded };
        for (let i = 0; i < entries.length; i++) {
            const e = this.tasks.get(this.fanOutTask(fo, i));
            if (!e)
                continue;
            fo.next = i + 1;
            if (e.state === 'done')
                continue;
            if (done.has(i))
                this.setTask(e, 'done', { ...e.file, worker: null, started: null, done_try: e.file.try || 1 });
            else
                fo.open.add(i);
        }
        return fo;
    }
    fanOutTask(fo, i) {
        return `${fo.key}.${String(i + 1).padStart(fo.width, '0')}.${fo.item}`;
    }
    saveState() {
        writeJson(stateFile(this.dir), this.state);
    }
    // Moves a task to a state: the new file is written, then the old one removed.
    setTask(e, state, file) {
        writeJson(taskFile(this.dir, state, file.id), file);
        if (e.state !== state)
            rmSync(taskFile(this.dir, e.state, file.id), { force: true });
        e.state = state;
        e.file = file;
        if (state === 'pending')
            this.pending.add(file.id);
        else
            this.pending.delete(file.id);
        if (state === 'done') {
            this.unrolled.add(file.id);
            this.changed = true;
        }
    }
    newTask(id, scope, item, type, entry_index, ready, disk_gb) {
        const file = { id, job: this.name, scope, item, type, entry_index, ...(disk_gb === undefined ? {} : { disk_gb }), ready, try: 0, failed_tries: 0, free_retry_used: false, worker: null, started: null, done_try: null, history: [] };
        const e = { state: 'pending', file };
        this.setTask(e, 'pending', file);
        this.tasks.set(id, e);
    }
    result(id) {
        const t = this.tasks.get(id).file;
        return t.done_try ? tryReadJson(join(tryDir(this.dir, id, t.done_try), 'result.json'), {}) : {};
    }
    // ---------- expanding ----------
    layout(cancelled = this.state.cancelled_parts ?? []) {
        return layOut({ pre: [], parts: {}, post: [], ...definedOf(this.implied.items) }, (this.implied.parts ?? []).map((p) => ({ ...p, cancelled: cancelled.includes(p.name) })), (k) => this.state.runs[k]?.count, (t) => isKeptOpen(this.source, this.implied.task_types[t]));
    }
    // Drops the parts none of whose tasks has started. The others named play to their end, and so does one the job can't
    // be laid out without (a fan-out in post that runs over its list, say). Returns what came of each.
    cancelParts(names) {
        const out = { cancelled: [], kept: [], unknown: [] };
        const started = new Set([...this.tasks.values()].filter((e) => e.state !== 'pending' || e.file.try > 0).map((e) => e.file.scope));
        const before = this.state.cancelled_parts ?? [];
        for (const name of new Set(names)) {
            if (before.includes(name))
                continue;
            if (!this.implied.parts?.some((p) => p.name === name)) {
                out.unknown.push(name);
                continue;
            }
            let can = !started.has(name);
            if (can)
                try {
                    this.layout([...before, ...out.cancelled, name]);
                }
                catch {
                    can = false;
                }
            out[can ? 'cancelled' : 'kept'].push(name);
        }
        if (!out.cancelled.length)
            return out;
        const gone = new Set(out.cancelled);
        for (const run of this.layout())
            if (gone.has(run.scope)) {
                delete this.state.runs[run.key];
                this.fanOuts.delete(run.key);
            }
        // The state first: it is what counts, and a start removes any task file left behind.
        this.state.cancelled_parts = [...before, ...out.cancelled];
        this.saveState();
        for (const [id, e] of this.tasks) {
            if (!gone.has(e.file.scope))
                continue;
            rmSync(taskFile(this.dir, e.state, id), { force: true });
            this.tasks.delete(id);
            this.pending.delete(id);
        }
        this.changed = true;
        return out;
    }
    // Makes everything whose waits are done: a task, a fan-out's or repeat's count (which lays out its contents, so the
    // layout is made again), a runner fan-out, a batch's next tasks. Returns whether every run of the job is done.
    advance(readyLow, readyHigh) {
        if (!this.goesOn)
            return false;
        for (const fo of this.fanOuts.values())
            this.writeMore(fo, readyLow, readyHigh);
        if (!this.changed)
            return this.complete;
        this.changed = false;
        for (;;) {
            const by = new Map(this.layout().map((r) => [r.key, r]));
            const memo = new Map();
            const done = (key) => this.runDone(by, key, memo);
            let laidMore = false;
            for (const run of by.values()) {
                if (this.made(run))
                    continue;
                if (run.kind === 'batch') {
                    // Its list has started: its fan-out is in the same one.
                    if (this.fanOuts.has(run.source ?? '') && run.after.slice(1).every(done))
                        this.batch(run, by);
                    continue;
                }
                if (!run.start.every(done) || !run.after.every(done) || (run.source !== null && !done(run.source)))
                    continue;
                if (run.kind === 'task')
                    this.makeTask(run, run.key, this.entryOf(run), this.depsFrom(by, run.gets));
                else if (run.kind === 'runner')
                    this.makeFanOut(run, by, readyLow, readyHigh);
                else {
                    this.state.runs[run.key] = { kind: run.kind, count: run.kind === 'fanout' ? this.listOf(run.source).length : this.rounds(run), expanded: now() };
                    this.saveState();
                    laidMore = true;
                }
            }
            if (laidMore)
                continue;
            memo.clear();
            return (this.complete = [...by.values()].filter((r) => r.parent === null).every((r) => done(r.key)));
        }
    }
    // The list a fan-out runs over, and the count of a repeat. A task that promised one and gave none is a mistake in
    // the source, not an empty fan-out.
    listOf(task) {
        const list = this.result(task).list;
        if (!Array.isArray(list))
            throw new Error(`task ${task}'s result has no list for the fan-out that runs over it`);
        return list;
    }
    rounds(run) {
        const n = this.result(run.source)[run.item.times.split('.')[1]];
        if (!(Number.isInteger(n) && n >= 0))
            throw new Error(`${run.key}: times (${run.item.times}) is ${JSON.stringify(n)}, not a whole number`);
        return n;
    }
    made(run) {
        if (run.kind === 'task')
            return this.tasks.has(run.key);
        if (run.kind === 'runner')
            return this.fanOuts.has(run.key);
        if (run.kind === 'batch')
            return this.state.runs[run.key]?.complete === true;
        return this.state.runs[run.key]?.count !== undefined;
    }
    isDone = (id) => this.tasks.get(id)?.state === 'done';
    runDone(by, key, memo) {
        const have = memo.get(key);
        if (have !== undefined)
            return have;
        const run = by.get(key);
        const fo = this.fanOuts.get(key);
        const rs = this.state.runs[key];
        let d = false;
        if (run?.kind === 'task')
            d = this.isDone(key);
        else if (run?.kind === 'runner')
            d = !!fo && fo.done.size >= fo.entries.length;
        else if (run?.kind === 'batch')
            d = rs?.complete === true && (rs.tasks ?? []).every(this.isDone);
        else if (run)
            d = run.count !== null && [...by.values()].every((x) => x.parent !== key || this.runDone(by, x.key, memo));
        memo.set(key, d);
        return d;
    }
    entryOf(run) {
        return run.entry ? { value: this.listOf(run.entry.of)[run.entry.index] ?? null, index: run.entry.index } : null;
    }
    // What a task gets from the runs its item names, in order: a task's result; a runner fan-out as one dep, its fan-in
    // copied into the task's folder; a batch's tasks' results; everything in a fan-out or repeat.
    depsFrom(by, keys) {
        return keys.flatMap((key) => {
            const run = by.get(key);
            if (!run)
                return [];
            if (run.kind === 'task')
                return [{ task: key, item: run.id, result: this.result(key) }];
            if (run.kind === 'runner')
                return [{ task: key, item: run.id, result: { tasks: this.fanOuts.get(key).entries.length }, fan_in: `deps/${key}.jsonl` }];
            if (run.kind === 'batch')
                return (this.state.runs[key]?.tasks ?? []).map((id) => ({ task: id, item: run.id, result: this.result(id) }));
            return this.depsFrom(by, [...by.values()].filter((x) => x.parent === key).map((x) => x.key));
        });
    }
    inputFor(run, task, item, entry, deps) {
        const { kind, parts, settings, carried } = this.implied;
        return {
            source: this.source.id, job: this.name, kind, task, scope: run.scope, item: item.id, type: item.type,
            part: parts?.find((p) => p.name === run.scope) ?? null, entry: entry?.value ?? null, entry_index: entry?.index ?? null,
            params: item.params ?? {}, settings: settings ?? {}, carried: carried ?? {}, cancelled_parts: this.state.cancelled_parts ?? [], deps,
        };
    }
    // The disk space a task needs: its type's disk_gb, or its fan-out entry's own.
    diskOf(type, entry, id) {
        const { disk_gb } = this.implied.task_types[type];
        const own = isObject(entry?.value) ? entry.value.disk_gb : undefined;
        if (disk_gb === undefined || own === undefined)
            return disk_gb;
        if (!isAmount(own))
            throw new Error(`task ${id}: its entry's disk_gb is ${JSON.stringify(own)}, not a number, 0 or more`);
        return own;
    }
    // Writes one task: its work folder, then its pending file. Its id is its place in the layout, so doing it again
    // after a crash makes nothing twice. `lines` are a batch's own part of its first dep's fan-in.
    makeTask(run, id, entry, deps, lines) {
        if (this.tasks.has(id))
            return;
        const disk_gb = this.diskOf(run.item.type, entry, id);
        const wd = workDir(this.dir, id);
        deps.forEach((d, n) => {
            if (!d.fan_in)
                return;
            const to = join(wd, d.fan_in);
            const from = fanInFile(this.dir, d.task, 'jsonl');
            if (lines && n === 0)
                writeText(to, lines.join('\n') + '\n');
            else if (existsSync(from)) {
                ensureDir(dirname(to));
                cpSync(from, to);
            }
        });
        writeJson(join(wd, 'input.json'), this.inputFor(run, id, run.item, entry, deps));
        this.newTask(id, run.scope, run.item.id, run.item.type, entry?.index ?? null, now(), disk_gb);
    }
    makeFanOut(run, by, readyLow, readyHigh) {
        const inner = run.item.pipeline[0];
        const entries = this.listOf(run.source);
        writeJson(fanInFile(this.dir, run.key, 'entries.json'), entries);
        writeJson(fanInFile(this.dir, run.key, 'input.json'), this.inputFor(run, run.key, inner, null, this.fanOutDeps(by, run)));
        const rs = { kind: 'runner', type: inner.type, expanded: now() };
        this.state.runs[run.key] = rs;
        this.saveState();
        const fo = this.loadFanOut(run.key, rs);
        this.fanOuts.set(run.key, fo);
        this.writeMore(fo, readyLow, readyHigh);
        if (!entries.length)
            this.changed = true;
    }
    // A runner has no work folder to copy a fan-in into, so its deps name the job's own, as absolute paths.
    fanOutDeps(by, run) {
        return this.depsFrom(by, run.gets).map((d) => (d.fan_in ? { ...d, fan_in: fanInFile(this.dir, d.task, 'jsonl') } : d));
    }
    // Makes the batches that have filled: one task per `every` lines of its fan-out's fan-in, in the order they were
    // written. How far it has read is saved after each, so a crash remakes nothing. Once the fan-out is done, the lines
    // left make a last, smaller batch.
    batch(run, by) {
        const src = this.fanOuts.get(run.source);
        const rs = (this.state.runs[run.key] ??= { kind: 'batch', tasks: [], offset: 0, complete: false, expanded: now() });
        const every = run.item.every;
        const width = Math.max(3, String(Math.ceil(src.entries.length / every)).length);
        const srcDone = src.done.size >= src.entries.length;
        const others = this.depsFrom(by, run.gets.slice(1));
        const make = (lines, offset) => {
            const n = rs.tasks.length;
            const id = `${run.key}.${String(n + 1).padStart(width, '0')}`;
            const dep = { task: src.key, item: by.get(src.key).id, result: { tasks: lines.length }, fan_in: `deps/${src.key}.jsonl` };
            this.makeTask(run, id, { value: { batch: n, tasks: lines.length }, index: n }, [dep, ...others], lines);
            rs.tasks.push(id);
            rs.offset = offset;
            this.saveState();
        };
        const file = fanInFile(this.dir, src.key, 'jsonl');
        const start = rs.offset ?? 0;
        const size = existsSync(file) ? statSync(file).size : 0;
        const buf = Buffer.alloc(Math.max(0, size - start));
        if (buf.length) {
            const fd = openSync(file, 'r');
            try {
                readSync(fd, buf, 0, buf.length, start);
            }
            finally {
                closeSync(fd);
            }
        }
        let taken = [];
        let at = 0;
        for (let nl = buf.indexOf(0x0a); nl >= 0; nl = buf.indexOf(0x0a, at)) {
            const line = buf.toString('utf8', at, nl);
            at = nl + 1;
            try {
                JSON.parse(line);
                taken.push(line);
            }
            catch {
                continue;
            } // a torn line: its task ran again
            if (taken.length === every) {
                make(taken, start + at);
                taken = [];
            }
        }
        if (!srcDone)
            return;
        if (taken.length)
            make(taken, size);
        rs.complete = true;
        this.saveState();
        this.changed = true;
    }
    writeMore(fo, low, high) {
        if (fo.next >= fo.entries.length)
            return;
        let ready = 0;
        for (const i of fo.open)
            if (this.pending.has(this.fanOutTask(fo, i)))
                ready++;
        if (ready >= low)
            return;
        for (; fo.next < fo.entries.length && ready < high; fo.next++) {
            if (fo.done.has(fo.next))
                continue;
            this.newTask(this.fanOutTask(fo, fo.next), fo.input.scope, fo.item, fo.type, fo.next, fo.ready);
            fo.open.add(fo.next);
            ready++;
        }
    }
    // ---------- tries ----------
    // Marks a task's next try started by a worker. Returns its number.
    startTry(id, worker) {
        const e = this.tasks.get(id);
        const n = e.file.try + 1;
        this.setTask(e, 'running', { ...e.file, try: n, worker, started: now() });
        return n;
    }
    input(id) {
        return readJson(join(workDir(this.dir, id), 'input.json'));
    }
    // What a task is given: its input as kept, and where the job's folder is now.
    given(input) {
        return { ...input, job_dir: this.dir };
    }
    isRunning(id, n) {
        const e = this.tasks.get(id);
        return e?.state === 'running' && e.file.try === n;
    }
    // Records a runner's good answer: its line goes into the fan-in, then the task is done.
    fanIn(fo, id, line) {
        if (!this.isRunning(id, line.try))
            return;
        appendLine(fanInFile(this.dir, fo.key, 'jsonl'), JSON.stringify(line));
        fo.done.add(line.i);
        fo.open.delete(line.i);
        this.endTry(id, line.try, { outcome: 'done' });
    }
    // Records a try's end and moves the task: done, back to pending, or failed. A stale try's end is ignored. A crashed
    // worker's first is free. `log` is a runner's, whose tasks have no try folder.
    endTry(id, n, end) {
        if (!this.isRunning(id, n))
            return;
        const e = this.tasks.get(id);
        const { outcome, error = null } = end;
        const free = outcome === 'worker_crash' && !e.file.free_retry_used;
        const counted = !['done', 'interrupted'].includes(outcome) && !free;
        const t = { try: n, worker: e.file.worker ?? '', started: e.file.started ?? '', ended: now(), outcome, error, counted };
        if (end.log !== undefined)
            Object.assign(t, { fix: end.fix ?? null, log: end.log });
        const file = { ...e.file, worker: null, started: null, history: [...e.file.history, t], free_retry_used: e.file.free_retry_used || free, failed_tries: e.file.failed_tries + (counted ? 1 : 0) };
        if (outcome === 'done') {
            this.setTask(e, 'done', { ...file, done_try: n });
            return;
        }
        const { retries } = this.implied.task_types[file.type];
        if (outcome === 'bad_input' || file.failed_tries > retries) {
            this.setTask(e, 'failed', file);
            this.failed = true;
            this.log(`task ${id} failed (${outcome}, try ${n}): ${error ?? ''}`);
        }
        else {
            this.setTask(e, 'pending', counted ? { ...file, ready: now() } : file);
            this.log(`task ${id}: ${outcome} on try ${n}${counted ? '' : ' (not counted)'}: ${error ?? ''}`);
        }
    }
    // Done tasks become lines in tasks.jsonl: the line is appended, then the file removed.
    rollUp() {
        for (const id of this.unrolled) {
            appendLine(join(this.dir, 'tasks.jsonl'), JSON.stringify(this.tasks.get(id).file));
            rmSync(taskFile(this.dir, 'done', id), { force: true });
        }
        this.unrolled.clear();
    }
    // What went wrong, and how to fix it, for error.txt.
    whatFailed() {
        const what = this.problem ? [this.problem] : [];
        const fix = new Set();
        for (const { state, file: t } of this.tasks.values()) {
            if (state !== 'failed')
                continue;
            const last = t.history.at(-1);
            const given = last?.log !== undefined ? last.fix : tryReadJson(join(tryDir(this.dir, t.id, t.try), 'result.json'), {}).fix;
            what.push(`task ${t.id} (${t.type}) failed after ${t.history.length} ${t.history.length === 1 ? 'try' : 'tries'}: ${last?.error ?? 'unknown'}\nlog: ${last?.log ?? `work/${t.id}/try${t.try}/log.txt`}`);
            if (given)
                fix.add(given);
        }
        fix.add(howToGoOn(this.source));
        return { what, fix: [...fix] };
    }
}
// How a job in error is put back, for error.txt.
export const howToGoOn = (s) => `To go on, ${s.submitted ? 'use the retry command' : `move this folder back into ${s.manifest.folders.in}`}: its done tasks are kept, the rest start over.`;
const definedOf = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

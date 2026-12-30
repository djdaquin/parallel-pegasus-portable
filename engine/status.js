// The status output: what the engine and its jobs are doing, read from files alone, so it works whether or not the
// engine is up, and writes nothing. For the service it covers every registered source; for a private run, its one.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { lockHolder, runFiles } from "./control.js";
import { isKeptOpen, needsOf, peekSource, takesOf, workerOf } from "./definitions.js";
import { listDir, readJson, tryReadJson } from "./files.js";
import { cameWith, checksIn, fanInFile, impliedFile, isCancelled, isStopped, jobPriority, jobsIn, ownPriority, readRolledUp, stateFile, tail, taskDir, TASK_STATES, tryDir } from "./jobs.js";
import { waitingIn } from "./intake.js";
import { layOut } from "./layout.js";
import { openEnded } from "./settings.js";
const LOG_LINES = 40;
const ENGINE_LOG_LINES = 300;
const ENGINE_LOG_BYTES = 128 * 1024; // the log only grows, so no more than this of its end is read
const DONE_SHOWN = 20; // of each source's finished jobs, the newest
const SHOWN = ['running', 'stopping', 'cancelling', 'pending', 'stopped', 'error', 'cancelled', 'done']; // in the order they are listed
function tasksOf(dir) {
    const out = readRolledUp(dir).map((file) => ({ state: 'done', file }));
    const seen = new Set(out.map((t) => t.file.id));
    for (const state of [...TASK_STATES].reverse()) {
        for (const f of listDir(taskDir(dir, state))) {
            const file = tryReadJson(join(taskDir(dir, state), f), null); // null: it moved on meanwhile
            if (file && !seen.has(file.id)) {
                seen.add(file.id);
                out.push({ state, file });
            }
        }
    }
    return out;
}
// By type: the tasks left, over how many of it run at once (now, or on average until now), times how long one takes.
function timeLeft(dir, state, tasks) {
    const types = new Map();
    const of = (type) => types.get(type) ?? types.set(type, { left: 0, running: 0, done: [] }).get(type);
    const made = new Map();
    for (const { state: st, file: f } of tasks) {
        const t = of(f.type);
        made.set(fanOutOf(f.id), (made.get(fanOutOf(f.id)) ?? 0) + 1);
        const last = f.history.at(-1);
        if (st === 'done') {
            if (last?.started)
                t.done.push({ start: Date.parse(last.started), end: Date.parse(last.ended) });
            continue;
        }
        if (st === 'failed')
            continue;
        t.left++;
        if (st === 'running')
            t.running++;
    }
    for (const [key, rs] of Object.entries(state.runs))
        if (rs.kind === 'runner' && rs.type)
            of(rs.type).left += entriesOf(dir, key) - (made.get(key) ?? 0);
    let ms = null;
    for (const { left, running, done } of types.values()) {
        if (!left || !done.length)
            continue;
        const spent = done.reduce((n, d) => n + d.end - d.start, 0);
        const span = Math.max(...done.map((d) => d.end)) - Math.min(...done.map((d) => d.start));
        ms = (ms ?? 0) + (left * spent) / done.length / (running || Math.max(1, spent / Math.max(1, span)));
    }
    return ms === null ? null : Math.round(ms / 1000);
}
const fanOutOf = (id) => id.split('.').slice(0, -2).join('.');
const entriesOf = (dir, key) => tryReadJson(fanInFile(dir, key, 'entries.json'), []).length;
function jobStatus(s, offset, place, name, beat) {
    const dir = join(s.folders[place], name);
    const j = readJson(impliedFile(dir));
    const state = readJson(stateFile(dir));
    const tasks = { pending: 0, running: 0, done: 0, failed: 0, to_come: 0 };
    const byFanOut = new Map();
    const all = tasksOf(dir);
    for (const t of all) {
        tasks[t.state]++;
        const key = fanOutOf(t.file.id);
        byFanOut.set(key, (byFanOut.get(key) ?? 0) + 1);
    }
    for (const [key, rs] of Object.entries(state.runs))
        if (rs.kind === 'runner')
            tasks.to_come += entriesOf(dir, key) - (byFanOut.get(key) ?? 0);
    const unfinished = place === 'pending' || place === 'running';
    const shown = place !== 'done' && isCancelled(dir) ? (unfinished ? 'cancelling' : 'cancelled') : unfinished && isStopped(dir) ? (tasks.running ? 'stopping' : 'stopped') : place;
    const own = ownPriority(s, j, state);
    const mine = beat?.sources.find((x) => x.id === s.key);
    const waits = mine?.held ?? (beat && !beat.on ? 'the queue to be on' : mine && !mine.on ? 'its source to be on' : null) ?? (mine?.preparing ? `${mine.preparing} to finish` : beat?.waiting.find((w) => w.source === s.key && w.job === name)?.for);
    return {
        source: s.key, name, kind: j.kind, memo: j.memo ?? null, state: shown, taken_in: state.taken_in,
        priority: jobPriority(s, offset, j, state), own_priority: own, came_with: own === cameWith(s, j) ? null : cameWith(s, j), tasks,
        time_left_s: shown === 'running' ? timeLeft(dir, state, all) : null,
        waits_for: ['pending', 'running'].includes(shown) && !tasks.running ? waits ?? null : null,
        cancelled_parts: state.cancelled_parts ?? [],
    };
}
const changedAt = (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
// The folders in `error` that never became a job. A refused submission leaves none.
function refusedOf(s) {
    if (s.submitted)
        return [];
    return listDir(s.folders.error).flatMap((name) => {
        const dir = join(s.folders.error, name);
        if (existsSync(impliedFile(dir)))
            return [];
        const error = errorText(dir);
        return error === null ? [] : [{ source: s.key, name, at: new Date(changedAt(join(dir, 'error.txt'))).toISOString(), error }];
    });
}
function errorText(dir) {
    try {
        return readFileSync(join(dir, 'error.txt'), 'utf8').trimEnd();
    }
    catch {
        return null;
    }
}
export function readDefinitions(s) {
    const names = (folder) => listDir(join(s.root, folder)).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).sort();
    return {
        id: s.id, name: s.manifest.name, path: s.root, default_priority: s.manifest.default_priority,
        counters: s.counters, prepare: (s.manifest.prepare ?? []).map((p) => p.name), kinds: names(s.manifest.job_kinds),
        worker_types: Object.entries(s.workerTypes).map(([name, w]) => ({ name, takes: w.takes, needs: w.needs ?? [], kept_open: !!w.command })),
        task_types: names(s.manifest.task_types).flatMap((name) => {
            const t = tryReadJson(join(s.root, s.manifest.task_types, `${name}.json`), null);
            return t ? [{ name, doc: t.doc ?? null, worker: workerOf(t), takes: takesOf(s, t), needs: needsOf(s, t), share: t.share ?? null, timeout_s: t.timeout_s, retries: t.retries, exclusive: !!t.exclusive, priority_adjust: t.priority_adjust ?? 0, disk_gb: t.disk_gb ?? null }] : [];
        }),
    };
}
// Each source's label. Submitted folders whose manifest and folder have the same name get parent folders until they differ.
function labelsOf(sources) {
    const parts = (path) => path.split(/[\\/]/).filter(Boolean);
    const at = (x, depth) => (x.ref.registered ? x.name : `${x.name} · ${parts(x.ref.path).slice(-depth).join('/')}`);
    return new Map(sources.map((x) => {
        let depth = 1;
        while (depth < parts(x.ref.path).length && sources.some((y) => y !== x && at(y, depth) === at(x, depth)))
            depth++;
        return [x.ref.id, at(x, depth)];
    }));
}
// What a worker is doing, in words.
const doing = (w, called) => (w.task ? `${called(w.task.source)}/${w.task.job} ${w.task.task}` : w.runner ? `${called(w.runner.source)}'s ${w.runner.type} runner, holding ${w.runner.holding}${w.runner.draining ? ', draining' : ''}` : 'nothing');
// Everything, or with `only` one source's part of it: its jobs, its workers and itself. The machine is always whole.
export function readStatus({ run, steering, totals, presets, deadAfterMs }, only) {
    const last = tryReadJson(runFiles(run).beat, null);
    const beat = lockHolder(run, deadAfterMs) !== null ? last : null;
    const now = beat ?? steering;
    const all = (beat?.sources ?? steering.sources).map((ref) => ({ ref, source: peekSource(ref.path, ref) }));
    const labels = labelsOf(all.map(({ ref, source }) => ({ ref, name: source?.manifest.name ?? ref.project })));
    const called = (id) => (all.find((x) => x.ref.id === id)?.ref.registered ? id : labels.get(id) ?? id);
    const opened = all.filter(({ ref }) => !only || ref.id === only);
    const jobs = [];
    const places = ['running', 'pending', 'error', 'done'];
    const counts = new Map();
    for (const { ref, source: s } of opened) {
        const count = { pending: 0, running: 0, stopping: 0, stopped: 0, cancelling: 0, cancelled: 0, error: 0, done: 0 };
        counts.set(ref.id, count);
        for (const p of places) {
            let names = s ? jobsIn(s, p) : [];
            if (p === 'error' || p === 'done')
                count[p] = names.length;
            if (p === 'error')
                count.error -= count.cancelled = names.filter((n) => isCancelled(join(s.folders.error, n))).length;
            if (p === 'done')
                names = names.map((n) => ({ n, at: changedAt(join(s.folders.done, n)) })).sort((a, b) => b.at - a.at).slice(0, DONE_SHOWN).map((x) => x.n);
            for (const n of names)
                try {
                    jobs.push(jobStatus(s, ref.priority_offset, p, n, beat));
                }
                catch { /* it moved on while we read it */ }
        }
    }
    const over = (j) => j.state === 'error' || j.state === 'cancelled' || j.state === 'done';
    for (const j of jobs)
        if (!over(j))
            counts.get(j.source)[j.state]++;
    jobs.sort((a, b) => SHOWN.indexOf(a.state) - SHOWN.indexOf(b.state) || (over(a) ? b.taken_in.localeCompare(a.taken_in) : 0) || b.priority - a.priority || a.taken_in.localeCompare(b.taken_in));
    const state = !beat ? 'down' : beat.restarting ? 'restarting' : beat.stopping ? 'stopping' : beat.on ? 'running' : 'off';
    const busy = (beat?.workers ?? []).filter((w) => w.task || w.runner?.holding);
    return {
        engine: { up: !!beat, pid: beat?.pid ?? null, heartbeat: last?.at ?? null },
        queue: { on: now.on, preset: now.preset, preset_changed: now.preset_changed, state, waiting_on: ['running', 'down'].includes(state) ? [] : busy.map((w) => doing(w, called)), asked: listDir(join(run, 'requests')).length },
        presets,
        resources: beat?.resources ?? Object.fromEntries(Object.entries(totals).map(([k, total]) => [k, { total, limit: steering.limits[k] ?? total, used: 0, open_ended: openEnded(k) }])),
        allowances: now.allowances,
        sources: opened.map(({ ref, source: s }) => ({
            preparing: null, held: s ? null : `it has no manifest that can be read (${ref.path})`, name: s?.manifest.name ?? ref.project, label: labels.get(ref.id),
            counters: Object.fromEntries(Object.entries(s?.counters ?? {}).map(([k, size]) => [k, { size, used: 0 }])), ...ref, in: (s ? waitingIn(s).length : 0) + steering.submissions.filter((x) => x.source === ref.id).length, jobs: counts.get(ref.id), checks: s ? checksIn(s).length : 0,
        })),
        jobs,
        refused: opened.flatMap(({ source: s }) => (s ? refusedOf(s) : [])).sort((a, b) => b.at.localeCompare(a.at)),
        workers: (beat?.workers ?? []).filter((w) => !only || (w.task ?? w.runner)?.source === only),
    };
}
// One job in full, null when the source has none of that name.
export function readJob(s, offset, name) {
    for (const place of ['running', 'pending', 'error', 'done']) {
        const root = s.folders[place];
        if (!root || !existsSync(impliedFile(join(root, name))))
            continue;
        const dir = join(root, name);
        const j = readJson(impliedFile(dir));
        const state = readJson(stateFile(dir));
        const items = { pre: j.items.pre ?? [], parts: j.items.parts ?? {}, post: j.items.post ?? [] };
        const layout = layOut(items, (j.parts ?? []).map((p) => ({ ...p, cancelled: state.cancelled_parts?.includes(p.name) })), (k) => state.runs[k]?.count, (t) => isKeptOpen(s, j.task_types[t]));
        return {
            ...jobStatus(s, offset, place, name, null),
            error: place === 'error' ? errorText(dir) : null,
            layout: layout.map(({ key, kind, after, start, source, parent, count }) => ({ key, kind, after, start, source, parent, count })),
            task_list: tasksOf(dir).map(({ state: st, file }) => {
                const last = file.history.at(-1);
                const failed = last && !['done', 'interrupted'].includes(last.outcome);
                return { ...file, state: st, log: failed ? tail(last.log ?? join(tryDir(dir, file.id, last.try), 'log.txt'), LOG_LINES) : null };
            }),
        };
    }
    return null;
}
// The end of the engine's own log, the oldest line first; [] before its first start. It is about every source it serves.
export function readLog(run) {
    let fd;
    try {
        fd = openSync(runFiles(run).log, 'r');
    }
    catch {
        return [];
    }
    try {
        const { size } = fstatSync(fd);
        const from = Math.max(0, size - ENGINE_LOG_BYTES);
        const bytes = Buffer.alloc(size - from);
        const text = bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, from));
        const lines = text.split(/\r?\n/).slice(from ? 1 : 0, -1); // not a first line cut in two, nor a last one still being written
        return lines.slice(-ENGINE_LOG_LINES);
    }
    finally {
        closeSync(fd);
    }
}
// Seconds as 45 s, 12 min or 3.5 h.
const span = (s) => (s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
// The priority a job came with, in the one order as its present one is.
const came = (j) => j.priority - j.own_priority + j.came_with;
export function statusText(s) {
    const { queue: q } = s;
    const called = (id) => { const x = s.sources.find((y) => y.id === id); return x && !x.registered ? x.label : id; };
    const lines = [s.engine.up ? `The engine is up (process ${s.engine.pid})${q.state === 'running' ? '' : `, ${q.state}`}` : 'The engine is not running'];
    if (q.preset)
        lines.push(`  preset: ${q.preset}${q.preset_changed ? ', changed since' : ''}`);
    if (!q.on)
        lines.push('  the queue is off');
    for (const w of q.waiting_on)
        lines.push(`  waiting for ${w}`);
    lines.push(`  in use: ${Object.entries(s.resources).map(([k, r]) => `${k} ${r.used}/${r.limit}${r.limit < r.total ? ` (of ${r.total})` : ''}`).join(', ')}`);
    const off = Object.entries(s.allowances).filter(([, on]) => !on).map(([k]) => k);
    if (off.length)
        lines.push(`  allowances off: ${off.join(', ')}`);
    for (const x of s.sources)
        if (!x.on || x.held || x.preparing)
            lines.push(`  ${called(x.id)}: ${[!x.on && 'off', x.held && `held: ${x.held}`, x.preparing && `preparing: ${x.preparing}`].filter(Boolean).join(', ')}`);
    if (!q.waiting_on.length)
        for (const w of s.workers)
            if (w.task || w.runner)
                lines.push(`  ${w.id}: ${doing(w, called)}`);
    for (const j of s.jobs) {
        const t = j.tasks;
        lines.push(`${j.state.padEnd(8)} ${called(j.source)}/${j.name} (${j.kind}, priority ${j.priority}${j.came_with === null ? '' : `, ${came(j)} when it came`}): ${t.done} done, ${t.running} running, ${t.pending + t.to_come} ready${t.failed ? `, ${t.failed} failed` : ''}${j.time_left_s === null ? '' : `, about ${span(j.time_left_s)} left`}${j.waits_for ? `; waits for ${j.waits_for}` : ''}`);
    }
    for (const r of s.refused)
        lines.push(`refused  ${called(r.source)}/${r.name}: ${r.error.split('\n')[1]?.trim() ?? ''}`);
    if (q.asked)
        lines.push(`${q.asked} asked for and not done yet`);
    if (!s.jobs.length)
        lines.push('No jobs');
    return lines.join('\n');
}

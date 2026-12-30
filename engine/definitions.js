// What a source defines, loaded and checked: its manifest, task types, worker types and kinds' items, and the implied
// jobs its intake writes. Every check reports every problem it finds, so nothing is found out at run time.
// Why each exists: knowledge/engine-notes/sources.md and task-contract.md.
//
// The manifest, parallel_pegasus.source.json at the source's root (paths are relative to it):
//   contract         the contract version it was written for (CONTRACT)
//   id, name         a short id, and the name people see
//   folders          { in, pending, running, error, run, done? }: run is the engine's own runtime folder there; without
//                    done, a finished job's folder is removed
//   job_kinds, task_types   the folders holding <kind>.json and <type>.json
//   intake           { command, timeout_s }: turns a job file into an implied job (intake.ts)
//   task             { command, env? }: starts one task, for every type without a command of its own
//   worker_types     { <name>: { takes, needs?, low_priority?, command?, linger_s? } }: with a command it is kept open
//                    (the command starts its runner) and needs linger_s; without, it runs one task per process
//   counters         { <name>: size }
//   prepare          [{ name, command, timeout_s }]
//   checks           a folder of job files that show the source works here, <check>.json each, not one of `folders`: the
//                    checks command submits a copy of each (checksIn, jobs.ts)
//   default_priority a job's priority when its implied job has none
//   on_failed_task   what a job does once one of its tasks has failed for good: stop (the default), nothing more of it
//                    starts; finish_what_can, every task that doesn't wait for the failed one still runs first
//
// A command is a list: a program (`node` is the engine's own Node, a path is from the source's root, anything else is
// on the PATH) and its arguments. Arguments and env values are templates, filled with absolute paths and values:
//   everywhere      {source}
//   a task          {task_file} {job_dir} {work_dir} {try_dir} {scratch} {try} {type}
//   a runner        {scratch}
//   intake          {file} {out}
// task.env also goes to runners, less the entries that use a value a runner doesn't have.
//
// A task type, <type>.json:
//   worker          process (the default), light, or one of the manifest's worker_types
//   command         replaces the manifest's task.command (not on a kept-open worker)
//   takes           a process type only, and needed there: { <machine resource or counter>: amount }
//   needs           [allowance]
//   share           a kept-open worker's type only, and needed there: how much of one worker a task fills. It may be above 1
//   timeout_s       how long a try may run; on a kept-open worker, how long it may hold tasks without finishing one
//   retries         failed tries allowed after the first
//   low_priority    run at low process priority (a kept-open worker type sets its own)
//   exclusive       runs alone on the machine (not on a kept-open worker)
//   priority_adjust added to its job's priority for this type's tasks, below 0 to go after the job's others
//   disk_gb         the most one task writes on its job's drive, less what it deletes, in GB of 2^30 bytes (not on a kept-open
//                   worker). In a fan-out whose entry is an object with a disk_gb of its own, that is used instead
//   doc             for people
//
// An implied job, implied_job.json:
//   source, name, kind, priority?, memo?   who it is
//   settings?, carried?   objects handed to every task, opaque to the engine
//   parts?          [{ name, type, ...its own fields }]
//   items           { pre, parts: { <part type>: [item] }, post } (layout.ts)
//   task_types      { <type>: task type }, one for every type its items name
//   run_by          { manifest, hash }: the manifest's full path and its contents' SHA-256. The engine adds it, never intake
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDir, listDir, readJson, tryReadJson } from "./files.js";
import { layOut } from "./layout.js";
import { findProgram } from "./platform.js";
export const CONTRACT = 1;
export const MANIFEST = 'parallel_pegasus.source.json';
export const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
// Names become file and folder names, and parts of task ids.
export const NAME_RE = /^[a-z0-9_][a-z0-9_-]{0,63}$/i;
export const workerOf = (t) => t.worker ?? 'process';
const BUILT_IN = ['process', 'light'];
export const isKeptOpen = (s, t) => !!t && !!s.workerTypes[workerOf(t)]?.command;
// What one task takes while it runs; for a kept-open type, what its whole worker takes.
export function takesOf(s, t) {
    const w = workerOf(t);
    if (w === 'light')
        return { light: 1 };
    return w === 'process' ? t.takes ?? {} : s.workerTypes[w]?.takes ?? {};
}
export const needsOf = (s, t) => [...(t.needs ?? []), ...(s.workerTypes[workerOf(t)]?.needs ?? [])];
// ---------- templates ----------
const TASK_VALUES = ['source', 'task_file', 'job_dir', 'work_dir', 'try_dir', 'scratch', 'try', 'type'];
const RUNNER_VALUES = ['source', 'scratch'];
const INTAKE_VALUES = ['source', 'file', 'out'];
const PREPARE_VALUES = ['source'];
const namesIn = (text) => [...text.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
export function fill(text, values) {
    return text.replace(/\{([a-z_]+)\}/g, (all, k) => values[k] ?? all);
}
// A command ready to start: its program found and its arguments filled.
export function fillCommand(source, command, values) {
    const program = findProgram(command[0], source.root);
    if (!program)
        throw new Error(`the program '${command[0]}' isn't there`);
    return [program, ...command.slice(1).map((a) => fill(a, values))];
}
// The manifest's task.env, less the entries that use a value not given.
export function fillEnv(source, values) {
    const env = Object.entries(source.manifest.task.env ?? {}).filter(([, v]) => namesIn(v).every((n) => n in values));
    return Object.fromEntries(env.map(([k, v]) => [k, fill(v, values)]));
}
// ---------- checks ----------
function checkKeys(where, o, known, problems) {
    for (const k of Object.keys(o))
        if (!known.includes(k))
            problems.push(`${where}: unknown key '${k}'`);
}
function checkCommand(where, c, root, values, problems) {
    if (!isStrings(c) || !c.length || !c[0]) {
        problems.push(`${where} must be a list: a program and its arguments`);
        return;
    }
    if (!findProgram(c[0], root))
        problems.push(`${where}: the program '${c[0]}' isn't there`);
    for (const a of c.slice(1))
        for (const n of namesIn(a))
            if (!values.includes(n))
                problems.push(`${where}: no value '{${n}}' here (there are ${values.map((v) => `{${v}}`).join(', ')})`);
}
function checkTakes(where, takes, totals, problems) {
    if (!isObject(takes)) {
        problems.push(`${where} must be { <resource>: <amount>, … }`);
        return;
    }
    for (const [r, n] of Object.entries(takes)) {
        if (!isAmount(n))
            problems.push(`${where}.${r} must be a number, 0 or more`);
        else if (!(r in totals))
            problems.push(`${where}: the machine has no resource '${r}', and the source no counter of that name`);
        else if (n > totals[r])
            problems.push(`${where}.${r} is ${n}, more than the ${totals[r]} there is`);
    }
}
function checkNeeds(where, needs, machine, problems) {
    if (needs === undefined)
        return;
    if (!isStrings(needs)) {
        problems.push(`${where} must be a list of allowances`);
        return;
    }
    for (const a of needs)
        if (!(a in machine.allowances))
            problems.push(`${where}: the machine has no allowance '${a}'`);
}
const TASK_TYPE_KEYS = ['worker', 'command', 'takes', 'needs', 'share', 'timeout_s', 'retries', 'low_priority', 'exclusive', 'priority_adjust', 'disk_gb', 'doc'];
function checkTaskType(where, t, s, machine, problems) {
    if (!isObject(t)) {
        problems.push(`${where} must be an object`);
        return;
    }
    checkKeys(where, t, TASK_TYPE_KEYS, problems);
    const worker = t.worker ?? 'process';
    if (typeof worker !== 'string' || !(BUILT_IN.includes(worker) || worker in s.workerTypes)) {
        problems.push(`${where}: no worker type '${String(worker)}'`);
        return;
    }
    const kept = !!s.workerTypes[worker]?.command;
    if (!(typeof t.timeout_s === 'number' && t.timeout_s > 0))
        problems.push(`${where}: timeout_s must be a number above 0`);
    if (!(Number.isInteger(t.retries) && t.retries >= 0))
        problems.push(`${where}: retries must be a whole number, 0 or more`);
    for (const k of ['low_priority', 'exclusive'])
        if (t[k] !== undefined && typeof t[k] !== 'boolean')
            problems.push(`${where}: ${k} must be true or false`);
    if (t.priority_adjust !== undefined && !Number.isFinite(t.priority_adjust))
        problems.push(`${where}: priority_adjust must be a number`);
    if (t.disk_gb !== undefined && !isAmount(t.disk_gb))
        problems.push(`${where}: disk_gb must be a number, 0 or more`);
    if (worker === 'process')
        checkTakes(`${where}: takes`, t.takes, { ...machine.resources, ...s.counters }, problems);
    else if (t.takes !== undefined)
        problems.push(`${where}: takes is only for a process type (the worker type ${worker} says what it takes)`);
    if (worker === 'light' && !((machine.resources.light ?? 0) >= 1))
        problems.push(`${where}: the machine has no light slot`);
    if (kept) {
        if (!(typeof t.share === 'number' && t.share > 0))
            problems.push(`${where}: a kept-open worker's type needs share, a number above 0`);
        for (const k of ['exclusive', 'command', 'low_priority', 'disk_gb'])
            if (t[k] !== undefined)
                problems.push(`${where}: ${k} isn't for a kept-open worker's type`);
    }
    else if (t.share !== undefined)
        problems.push(`${where}: share is only for a kept-open worker's type`);
    if (t.command !== undefined)
        checkCommand(`${where}: command`, t.command, s.root, TASK_VALUES, problems);
    checkNeeds(`${where}: needs`, t.needs, machine, problems);
}
const ITEM_KEYS = ['id', 'type', 'params', 'after', 'every', 'for_each', 'times', 'first', 'pipeline'];
// Every item's shape and task type, then a trial layout (every fan-out and repeat with one entry), which finds names
// that name nothing.
function checkItems(where, items, parts, typeOf, s, problems) {
    const before = problems.length;
    const kept = (type) => isKeptOpen(s, typeOf(type));
    const checkList = (at, its, inRepeat) => {
        if (!Array.isArray(its)) {
            problems.push(`${at} must be a list of items`);
            return;
        }
        const ids = new Set();
        its.forEach((raw, k) => {
            if (!isObject(raw) || typeof raw.id !== 'string' || !NAME_RE.test(raw.id) || ['prev', 'last'].includes(raw.id)) {
                problems.push(`${at}[${k}]: each item needs an id of letters, digits, - and _ (not prev or last)`);
                return;
            }
            const it = raw;
            const w = `${at}.${it.id}`;
            checkKeys(w, raw, ITEM_KEYS, problems);
            if (ids.has(it.id.toLowerCase()))
                problems.push(`${w}: id used twice`);
            ids.add(it.id.toLowerCase());
            if (it.after !== undefined && !isStrings(it.after))
                problems.push(`${w}: after must be a list of item names`);
            if ([it.type, it.for_each, it.times].filter((x) => x !== undefined).length !== 1) {
                problems.push(`${w}: an item is a task (type), a fan-out (for_each) or a repeat (times)`);
                return;
            }
            if (it.type !== undefined) {
                if (it.pipeline !== undefined || it.first !== undefined)
                    problems.push(`${w}: a task item has no pipeline or first`);
                if (it.params !== undefined && !isObject(it.params))
                    problems.push(`${w}: params must be an object`);
                if (!typeOf(it.type))
                    problems.push(`${w}: no task type '${it.type}'`);
                else if (kept(it.type))
                    problems.push(`${w}: task type ${it.type} runs on a kept-open worker, so it must be the only item of a fan-out`);
                if (it.every !== undefined && !(Number.isInteger(it.every) && it.every >= 1))
                    problems.push(`${w}: every must be a whole number, 1 or more`);
                return;
            }
            if (it.every !== undefined || it.params !== undefined)
                problems.push(`${w}: every and params are for task items`);
            if (!Array.isArray(it.pipeline) || !it.pipeline.length) {
                problems.push(`${w}: a fan-out or repeat needs a pipeline of items`);
                return;
            }
            if (it.for_each !== undefined) {
                if (it.first !== undefined)
                    problems.push(`${w}: first is for a repeat`);
                const only = it.pipeline.length === 1 ? it.pipeline[0] : undefined;
                if (only?.type && kept(only.type)) {
                    if (only.after !== undefined && !isStrings(only.after))
                        problems.push(`${w}.${only.id}: after must be a list of item names`);
                    if (!NAME_RE.test(only.id ?? ''))
                        problems.push(`${w}[0]: each item needs an id of letters, digits, - and _`);
                    if (only.every !== undefined)
                        problems.push(`${w}.${only.id}: a kept-open worker's task can't batch`);
                    return;
                }
                if (it.pipeline.some((x) => x?.for_each !== undefined || x?.times !== undefined))
                    problems.push(`${w}: a fan-out holds no fan-out or repeat of its own`);
            }
            else {
                if (typeof it.times !== 'string' || !/^[^.]+\.[^.]+$/.test(it.times))
                    problems.push(`${w}: times must be <task item>.<result key>`);
                if (inRepeat)
                    problems.push(`${w}: a repeat holds no repeat of its own`);
                if (it.first !== undefined && !(isObject(it.first) && isStrings(Object.values(it.first))))
                    problems.push(`${w}: first must be { <item id>: <item name> }`);
            }
            checkList(`${w}.pipeline`, it.pipeline, inRepeat || it.times !== undefined);
        });
    };
    checkList(`${where}: pre`, items.pre, false);
    checkList(`${where}: post`, items.post, false);
    if (!isObject(items.parts))
        problems.push(`${where}: parts must be { <part type>: [item] }`);
    else
        for (const [t, its] of Object.entries(items.parts))
            checkList(`${where}: parts.${t}`, its, false);
    if (problems.length > before)
        return;
    try {
        const runs = layOut(items, parts, () => 1, kept);
        if (!runs.length)
            problems.push(`${where}: there are no items`);
        for (const r of runs) {
            const src = r.kind === 'batch' ? runs.find((x) => x.key === r.source) : null;
            if (r.kind === 'batch' && (src?.kind !== 'runner' || src.parent !== r.parent))
                problems.push(`${where}: item ${r.id}: every batches its first after, which must be a fan-out of a kept-open worker's task in the same list`);
        }
    }
    catch (e) {
        problems.push(`${where}: ${e.message}`);
    }
}
const MANIFEST_KEYS = ['contract', 'id', 'name', 'folders', 'job_kinds', 'task_types', 'intake', 'task', 'worker_types', 'counters', 'prepare', 'checks', 'default_priority', 'on_failed_task'];
const FOLDERS = ['in', 'pending', 'running', 'error', 'run'];
const naming = (id, as) => ({ id, key: as?.id ?? id, submitted: as ? !as.registered : false });
// Loads a source and checks everything it defines against the machine. Throws with every problem found.
export function loadSource(path, machine, as) {
    const root = resolve(path);
    const file = join(root, MANIFEST);
    if (!existsSync(file))
        throw new Error(`${root} isn't a source: it has no ${MANIFEST}`);
    const m = readJson(file);
    const problems = [];
    const fail = () => new Error(`${root} can't be a source:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    if (!isObject(m)) {
        problems.push('the manifest must be an object');
        throw fail();
    }
    if (m.contract !== CONTRACT) {
        problems.push(`contract ${JSON.stringify(m.contract)} isn't served (this engine serves ${CONTRACT})`);
        throw fail();
    }
    checkKeys('the manifest', m, MANIFEST_KEYS, problems);
    if (typeof m.id !== 'string' || !NAME_RE.test(m.id))
        problems.push('id must be a short name of letters, digits, - and _');
    if (typeof m.name !== 'string' || !m.name)
        problems.push('name must be a name for people');
    if (typeof m.default_priority !== 'number')
        problems.push('default_priority must be a number');
    if (m.on_failed_task !== undefined && !['stop', 'finish_what_can'].includes(m.on_failed_task))
        problems.push("on_failed_task must be 'stop' or 'finish_what_can'");
    const inSource = (where, p) => {
        if (typeof p !== 'string' || !p || /^([\\/]|[a-z]:)/i.test(p) || p.split(/[\\/]/).includes('..')) {
            problems.push(`${where} must be a path inside the source`);
            return root;
        }
        return join(root, p);
    };
    const f = (isObject(m.folders) ? m.folders : {});
    checkKeys('folders', f, [...FOLDERS, 'done'], problems);
    const folders = { ...Object.fromEntries(FOLDERS.map((k) => [k, inSource(`folders.${k}`, f[k])])), done: f.done === undefined ? null : inSource('folders.done', f.done) };
    const used = Object.values(folders).filter((p) => p !== null);
    if (new Set(used).size !== used.length)
        problems.push('folders: two of them are the same');
    const checks = m.checks === undefined ? null : inSource('checks', m.checks);
    if (checks !== null && checks !== root) {
        if (used.includes(checks))
            problems.push("checks: that is one of the source's job folders, whose files the engine moves");
        else if (!isDir(checks))
            problems.push(`checks: there is no folder ${m.checks}`);
    }
    const s = { ...naming(m.id, as), root, manifest: m, folders, checks, counters: {}, workerTypes: {} };
    if (m.counters !== undefined && !isObject(m.counters))
        problems.push('counters must be { <name>: <size>, … }');
    else
        for (const [k, n] of Object.entries(m.counters ?? {})) {
            if (!isAmount(n))
                problems.push(`counters.${k} must be a number, 0 or more`);
            else if (k in machine.resources)
                problems.push(`counters.${k}: that is a machine resource's name`);
            else
                s.counters[k] = n;
        }
    const totals = { ...machine.resources, ...s.counters };
    if (!isObject(m.intake))
        problems.push('intake must be { command, timeout_s }');
    else {
        checkCommand('intake.command', m.intake.command, root, INTAKE_VALUES, problems);
        if (!(m.intake.timeout_s > 0))
            problems.push('intake.timeout_s must be a number above 0');
    }
    if (!isObject(m.task))
        problems.push('task must be { command, env? }');
    else {
        checkCommand('task.command', m.task.command, root, TASK_VALUES, problems);
        if (m.task.env !== undefined && !(isObject(m.task.env) && isStrings(Object.values(m.task.env))))
            problems.push('task.env must be { <NAME>: <text>, … }');
        else
            for (const [k, v] of Object.entries(m.task.env ?? {}))
                for (const n of namesIn(v))
                    if (!TASK_VALUES.includes(n))
                        problems.push(`task.env.${k}: no value '{${n}}' here`);
    }
    if (m.prepare !== undefined && !Array.isArray(m.prepare))
        problems.push('prepare must be a list of { name, command, timeout_s }');
    else
        for (const [i, p] of (m.prepare ?? []).entries()) {
            if (!isObject(p) || typeof p.name !== 'string' || !p.name) {
                problems.push(`prepare[${i}] needs a name for people`);
                continue;
            }
            checkCommand(`prepare[${i}].command`, p.command, root, PREPARE_VALUES, problems);
            if (!(p.timeout_s > 0))
                problems.push(`prepare[${i}].timeout_s must be a number above 0`);
        }
    if (m.worker_types !== undefined && !isObject(m.worker_types))
        problems.push('worker_types must be { <name>: worker type, … }');
    else
        for (const [k, wt] of Object.entries(m.worker_types ?? {})) {
            const where = `worker_types.${k}`;
            if (!NAME_RE.test(k) || BUILT_IN.includes(k))
                problems.push(`${where}: that name can't be used`);
            if (!isObject(wt)) {
                problems.push(`${where} must be an object`);
                continue;
            }
            checkKeys(where, wt, ['takes', 'needs', 'low_priority', 'command', 'linger_s', 'doc'], problems);
            checkTakes(`${where}: takes`, wt.takes, totals, problems);
            checkNeeds(`${where}: needs`, wt.needs, machine, problems);
            if (wt.command !== undefined) {
                checkCommand(`${where}: command`, wt.command, root, RUNNER_VALUES, problems);
                if (!isAmount(wt.linger_s))
                    problems.push(`${where}: a kept-open worker type needs linger_s, a number, 0 or more`);
            }
            else if (wt.linger_s !== undefined)
                problems.push(`${where}: linger_s is only for a kept-open worker type (one with a command)`);
            s.workerTypes[k] = wt;
        }
    const readAll = (where, folder) => {
        const out = new Map();
        const dir = inSource(where, folder);
        if (dir === root)
            return out;
        for (const n of listDir(dir).filter((x) => x.endsWith('.json')).sort()) {
            try {
                out.set(n.slice(0, -5), readJson(join(dir, n)));
            }
            catch (e) {
                problems.push(`${String(folder)}/${n}: ${e.message}`);
            }
        }
        return out;
    };
    const types = readAll('task_types', m.task_types);
    if (!types.size)
        problems.push(`task_types: no task type in ${String(m.task_types)}`);
    for (const [name, t] of types)
        checkTaskType(`task type ${name}`, t, s, machine, problems);
    for (const [name, k] of readAll('job_kinds', m.job_kinds)) {
        if (!isObject(k)) {
            problems.push(`kind ${name} must be an object`);
            continue;
        }
        const parts = isObject(k.parts) ? Object.entries(k.parts).map(([t, p]) => [t, isObject(p) ? p.pipeline ?? [] : p]) : [];
        checkItems(`kind ${name}`, { pre: k.pre ?? [], parts: Object.fromEntries(parts), post: k.post ?? [] }, parts.map(([t]) => ({ name: `a-${t}`, type: t })), (t) => types.get(t), s, problems);
    }
    if (problems.length)
        throw fail();
    return s;
}
// A text that changes whenever a source's manifest, task types or kinds do.
export function definitionsStamp(path) {
    const root = resolve(path);
    const file = join(root, MANIFEST);
    const m = tryReadJson(file, null);
    const parts = [];
    try {
        parts.push(readFileSync(file, 'utf8'));
    }
    catch { /* it isn't there */ }
    for (const folder of [m?.task_types, m?.job_kinds]) {
        if (typeof folder !== 'string')
            continue;
        for (const n of listDir(join(root, folder)).sort()) {
            try {
                const st = statSync(join(root, folder, n));
                parts.push(`${folder}/${n} ${st.mtimeMs} ${st.size}`);
            }
            catch { /* just removed */ }
        }
    }
    return parts.join('\n');
}
// A source as its manifest has it, unchecked: enough to read its jobs' files, never to run them. Null when the
// manifest doesn't even say where they are.
export function peekSource(path, as) {
    const root = resolve(path);
    const m = tryReadJson(join(root, MANIFEST), null);
    if (!isObject(m) || !isObject(m.folders) || !FOLDERS.every((k) => typeof m.folders[k] === 'string'))
        return null;
    const folders = { done: null, ...Object.fromEntries(Object.entries(m.folders).map(([k, p]) => [k, join(root, String(p))])) };
    return { ...naming(m.id, as), root, manifest: m, folders, checks: typeof m.checks === 'string' ? join(root, m.checks) : null, counters: isObject(m.counters) ? m.counters : {}, workerTypes: isObject(m.worker_types) ? m.worker_types : {} };
}
const IMPLIED_KEYS = ['source', 'name', 'kind', 'priority', 'memo', 'settings', 'carried', 'parts', 'items', 'task_types', 'run_by'];
// What a job is run by, for its implied job.
export function runBy(s) {
    const manifest = join(s.root, MANIFEST);
    return { manifest, hash: createHash('sha256').update(readFileSync(manifest)).digest('hex') };
}
// Everything wrong with an implied job of this name, [] when it can run.
export function checkImplied(source, name, j, machine) {
    const problems = [];
    const at = 'the implied job';
    if (!isObject(j))
        return [`${at} must be an object`];
    checkKeys(at, j, IMPLIED_KEYS, problems);
    if (j.source !== source.id)
        problems.push(`${at}: source must be '${source.id}'`);
    if (j.name !== name)
        problems.push(`${at}: name must be '${name}', the job file's`);
    if (typeof j.kind !== 'string' || !j.kind)
        problems.push(`${at}: kind must be a string`);
    if (j.priority !== undefined && typeof j.priority !== 'number')
        problems.push(`${at}: priority must be a number`);
    if (j.memo != null && typeof j.memo !== 'string')
        problems.push(`${at}: memo must be a string`);
    for (const k of ['settings', 'carried'])
        if (j[k] !== undefined && !isObject(j[k]))
            problems.push(`${at}: ${k} must be an object`);
    const items = isObject(j.items) ? j.items : null;
    if (!items)
        problems.push(`${at}: items must be { pre, parts, post }`);
    const parts = [];
    const names = new Set(['job']);
    if (j.parts !== undefined && !Array.isArray(j.parts))
        problems.push(`${at}: parts must be a list`);
    else
        for (const [i, p] of (j.parts ?? []).entries()) {
            if (!isObject(p) || typeof p.name !== 'string' || !NAME_RE.test(p.name) || typeof p.type !== 'string') {
                problems.push(`${at}: parts[${i}] needs a valid name and a type`);
                continue;
            }
            if (names.has(p.name.toLowerCase()))
                problems.push(`${at}: the part name '${p.name}' is taken`);
            if (items && !(isObject(items.parts) && p.type in items.parts))
                problems.push(`${at}: part ${p.name}: no items for part type '${p.type}'`);
            names.add(p.name.toLowerCase());
            parts.push({ name: p.name, type: p.type });
        }
    if (!isObject(j.task_types))
        problems.push(`${at}: task_types must be { <type>: task type }`);
    else
        for (const [k, t] of Object.entries(j.task_types))
            checkTaskType(`${at}: task type ${k}`, t, source, machine, problems);
    if (!problems.length)
        checkItems(at, { pre: items.pre ?? [], parts: items.parts ?? {}, post: items.post ?? [] }, parts, (t) => j.task_types[t], source, problems);
    return problems;
}

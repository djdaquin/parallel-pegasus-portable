#!/usr/bin/env node
// The parallel-pegasus command.
//
// A private run, by a source's path:
//   run --source <path> [--log] [settings]
//                                       serves that one source, and exits when its jobs are over: with 0 when each finished,
//                                       1 when one failed, was refused or can never end. It says where its log is, then how
//                                       it ended; --log prints the log as it goes. Ctrl+C stops it now; unfinished tasks
//                                       run again next time
//   stop --source <path>                asks it to finish what runs and exit
//   status --source <path> [--job <name> | --log] [--json]
// Settings, over the engine's defaults (settings.ts): --settings <file>, --resource <name>=<amount> (any number of
// times), --allow <name>, --forbid <name>.
//
// The service, whose config is in a home folder (service.ts): this package's own, PARALLEL_PEGASUS_HOME or --home <path>:
//   serve                               runs it; exits with RESTART_CODE (control.ts) when it was asked to restart
//   register <path> [--offset <n>]      adds a source, or changes its offset (--offset=-<n> below 0)
//   unregister <id>
//   preset <name>                       every limit, and the switches it names
//   limit <resource> <amount>
//   allow <allowance> on|off            takes_in_new_jobs off leaves dropped job files alone
//   on, off                             the whole queue
//   submit <job file> [--source <folder>] [--wait]
//                                       one job of a folder, this one by default, registered or not: says its place in the
//                                       one order, or why it is refused (1). --wait says how it ended instead: 0 finished,
//                                       1 failed
//   source <source> on|off              on also lets a source whose prepare failed try again
//   project <id> on|off                 every source whose manifest has that id
//   retry <source> <job>                a failed job goes on from where it failed
//   dismiss <source> <job>              a failed job is no longer shown; its folder stays
//   restart                             once nothing runs
//   status [--log | --source <source> [--job <name> | --definitions]] [--json]
//                                       --log is the end of the engine's log: about every source, so it takes no source
// A <source> is a registered one's id, or the path of any the service has.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { findSource, lockedFrom, lockHolder, requestStop, runFiles, TAKES_IN } from "./control.js";
import { loadSource, NAME_RE, peekSource } from "./definitions.js";
import { Engine } from "./engine.js";
import { readJson, tryReadJson } from "./files.js";
import { impliedFile, jobsIn, stateFile } from "./jobs.js";
import { checkRequest, homeFiles, readConfig, register, sendRequest, Service, submit, takeAnswer, unregister } from "./service.js";
import { privateSettings } from "./settings.js";
import { readDefinitions, readJob, readLog, readStatus, statusText } from "./status.js";
const USAGE = `usage: parallel-pegasus <command> [--home <path>]
  serve | restart | on | off | preset <name> | limit <resource> <amount> | allow <allowance> on|off
  register <path> [--offset <n>] | unregister <id> | submit <job file> [--source <folder>] [--wait]
  source <source> on|off | project <id> on|off | retry <source> <job> | dismiss <source> <job>
  status [--log | --source <source> [--job <name> | --definitions]] [--json]
a private run: run | stop | status --source <path> [--settings <file>] [--resource <name>=<amount>]… [--allow <name>]… [--forbid <name>]… [--job <name> | --log] [--json]`;
const list = { type: 'string', multiple: true, default: [] };
const POLL_MS = 250; // how often a submit looks how things stand
class Usage extends Error {
}
const { values: v, positionals: [cmd, ...args] } = parse();
function parse() {
    try {
        return parseArgs({
            allowPositionals: true,
            options: { source: { type: 'string' }, settings: { type: 'string' }, resource: list, allow: list, forbid: list, job: { type: 'string' }, json: { type: 'boolean', default: false }, definitions: { type: 'boolean', default: false }, log: { type: 'boolean', default: false }, wait: { type: 'boolean', default: false }, home: { type: 'string' }, offset: { type: 'string' } },
        });
    }
    catch (e) {
        console.error(`${e.message}\n${USAGE}`);
        process.exit(2);
    }
}
const home = resolve(v.home ?? process.env.PARALLEL_PEGASUS_HOME ?? join(import.meta.dirname, '..'));
function number(text, what) {
    if (!text?.trim() || !Number.isFinite(Number(text)))
        throw new Error(`${what} must be a number, not '${text ?? ''}'`);
    return Number(text);
}
function onOff(text) {
    if (text !== 'on' && text !== 'off')
        throw new Usage();
    return text === 'on';
}
// Runs an engine until it exits by itself or is interrupted.
async function serve(o, quiet = false) {
    const engine = new Engine({ ...o, log: quiet ? undefined : (l) => console.log(l) });
    engine.start();
    if (quiet)
        console.log(`its log: ${runFiles(o.run).log}`);
    process.once('SIGINT', () => engine.abort('interrupted', 130));
    process.once('SIGTERM', () => engine.abort('terminated', 143));
    const code = await engine.done;
    if (quiet)
        console.log(engine.outcome);
    return code;
}
function status(e, only) {
    if (v.log) {
        const lines = readLog(e.run);
        console.log(v.json ? JSON.stringify(lines, null, 2) : lines.join('\n'));
        return 0;
    }
    if (v.job) {
        const ref = e.steering.sources.find((s) => s.id === only);
        const source = ref && peekSource(ref.path, ref);
        const job = source && readJob(source, ref.priority_offset, v.job);
        if (!job) {
            console.error(`no job '${v.job}'`);
            return 1;
        }
        console.log(JSON.stringify(job, null, 2));
        return 0;
    }
    if (v.definitions) {
        const source = peekSource(e.steering.sources.find((s) => s.id === only).path);
        if (!source) {
            console.error(`${only} has no manifest that can be read`);
            return 1;
        }
        console.log(JSON.stringify(readDefinitions(source), null, 2));
        return 0;
    }
    const s = readStatus(e, only);
    console.log(v.json ? JSON.stringify(s, null, 2) : statusText(s));
    return 0;
}
// ---------- a private run ----------
async function privateRun(path) {
    const resources = Object.fromEntries(v.resource.map((r) => {
        const [, k, n] = /^([^=]+)=(\d+(?:\.\d+)?)$/.exec(r) ?? [];
        if (!k)
            throw new Error(`--resource takes <name>=<amount>, not '${r}'`);
        return [k, Number(n)];
    }));
    const allowances = Object.fromEntries([...v.allow.map((a) => [a, true]), ...v.forbid.map((a) => [a, false])]);
    const settings = privateSettings(...(v.settings ? [readJson(resolve(v.settings))] : []), { resources, allowances });
    // The status starts nothing, so it takes a source that couldn't run here.
    const source = cmd === 'status' ? peekSource(path) : loadSource(path, settings);
    if (!source) {
        console.error(`${resolve(path)} has no manifest that can be read`);
        return 1;
    }
    const { run } = source.folders;
    const deadAfterMs = settings.scheduler.engine_dead_after_ms;
    const steering = {
        on: true, preset: null, preset_changed: false, limits: settings.resources, allowances: settings.allowances,
        sources: [{ id: source.id, project: source.id, registered: true, path: source.root, priority_offset: 0, on: true }],
        submissions: [],
    };
    const holder = lockHolder(run, deadAfterMs);
    if (cmd === 'stop') {
        if (!holder) {
            console.error('nothing is serving this source');
            return 1;
        }
        if (lockedFrom(run) !== run) {
            console.error(`the service serves this source: 'source ${source.id} off' keeps its tasks from starting`);
            return 1;
        }
        requestStop(run);
        console.log('asked to stop: it exits once what runs has finished');
        return 0;
    }
    // The service's heartbeat when it is what serves this source.
    if (cmd === 'status')
        return status({ run: (holder && lockedFrom(run)) || run, steering, totals: settings.resources, presets: {}, deadAfterMs }, source.id);
    return serve({ run, settings, steer: () => steering, untilDone: true }, !v.log);
}
// ---------- the service ----------
const isUp = () => lockHolder(homeFiles(home).run, readConfig(home).settings.scheduler.engine_dead_after_ms) !== null;
// Hands the service one job. Says what came of its intake or, with --wait, of the job.
async function submitJob(path) {
    // An installed copy has no service of its own, so it must be told where the service is.
    if (!v.home && !process.env.PARALLEL_PEGASUS_HOME && !existsSync(homeFiles(home).shared)) {
        console.error("nothing was submitted: it doesn't know where the service is. Name the service's home folder with --home <path>, or in the environment variable PARALLEL_PEGASUS_HOME.\nWhere there is no service (a cloud session), use a private run: parallel-pegasus run --source <path>");
        return 1;
    }
    const name = basename(path).replace(/\.json$/i, '');
    if (!/\.json$/i.test(path) || !NAME_RE.test(name))
        throw new Error(`${basename(path)} can't be a job file: name it <job>.json, the job with letters, digits, - and _, at most 64`);
    const text = readFileSync(resolve(path), 'utf8');
    if (!isUp()) {
        console.error("the service isn't running, so nothing was submitted");
        return 1;
    }
    const service = new Service(home);
    const folder = v.source === undefined ? resolve('.') : findSource(service.steering().sources, v.source)?.path ?? resolve(v.source);
    const source = loadSource(folder, service.settings);
    const id = submit(home, source.root, source.id, name, text);
    const said = new Set();
    const say = (line) => { if (!said.has(line))
        console.log(line); said.add(line); };
    const pause = () => new Promise((r) => { setTimeout(r, POLL_MS); });
    const beat = () => tryReadJson(runFiles(service.run).beat, null);
    let answer = takeAnswer(home, id);
    for (; !answer; await pause(), answer = takeAnswer(home, id)) {
        const b = beat();
        const off = b && !b.on ? 'the queue is off' : b?.allowances[TAKES_IN] === false ? `${TAKES_IN} is off` : null;
        if (off)
            say(`${name} waits to be taken in: ${off}`);
        else if (!v.wait && !isUp())
            say(`${name} waits to be taken in: the service has stopped`);
        else
            continue;
        if (!v.wait) {
            console.log('If it is refused then, the log says so (status --log)');
            return 0;
        }
    }
    if ('refused' in answer) {
        console.error(`${name} is refused:\n${answer.refused.map((l) => `  - ${l}`).join('\n')}`);
        return 1;
    }
    const { source: key, priority, ahead } = answer;
    const mine = () => beat()?.sources.find((s) => s.id === key);
    const sayOff = () => {
        if (beat()?.on === false)
            say(`${name} waits: the queue is off`);
        else if (mine()?.on === false)
            say(`${name} waits: its source is off`);
    };
    if (!v.wait) {
        console.log(`${name} is taken in: priority ${priority}, with ${ahead} ${ahead === 1 ? 'job' : 'jobs'} ahead of it`);
        sayOff();
        return 0;
    }
    for (;; await pause()) {
        sayOff();
        const end = endOf(source, name, id);
        if (end) {
            console.log(end.said);
            return end.code;
        }
        const held = mine()?.held;
        if (held) {
            console.log(`${name} can't go on: its source is held: ${held}`);
            return 1;
        }
    }
}
// How a submitted job ended, null while it hasn't. Its folder only moves on, so looking in the order it moves misses
// nothing; one that is in none of them finished, since a source may keep no finished job.
function endOf(s, name, id) {
    if (!existsSync(s.root))
        return { code: 1, said: `${name} ended: ${s.root} is gone` };
    for (const place of ['in', 'pending', 'running', 'error']) {
        const dir = join(s.folders[place], name);
        if (!existsSync(impliedFile(dir)))
            continue;
        const state = tryReadJson(stateFile(dir), null);
        if (state && state.submission !== id)
            continue; // an older job of its name
        if (place !== 'error')
            return null;
        const why = /^ {2}- (.*)$/m.exec(readFileSync(join(dir, 'error.txt'), 'utf8'))?.[1] ?? 'no reason given';
        return { code: 1, said: `${name} failed: ${why} (${join(dir, 'error.txt')})` };
    }
    return { code: 0, said: `${name} finished` };
}
// The request a control command makes, null when it isn't one.
function requestOf(sources) {
    const [a, b] = args;
    const source = () => findSource(sources(), a)?.id ?? a;
    const takes = (n) => { if (args.length !== n)
        throw new Usage(); };
    switch (cmd) {
        case 'on':
        case 'off':
            takes(0);
            return { do: 'queue', on: cmd === 'on' };
        case 'preset':
            takes(1);
            return { do: 'preset', name: a };
        case 'limit':
            takes(2);
            return { do: 'limit', resource: a, amount: number(b, 'the amount') };
        case 'allow':
            takes(2);
            return { do: 'allow', allowance: a, on: onOff(b) };
        case 'source':
            takes(2);
            return { do: 'source', id: source(), on: onOff(b) };
        case 'project':
            takes(2);
            return { do: 'project', id: a, on: onOff(b) };
        case 'retry':
        case 'dismiss':
            takes(2);
            return { do: cmd, id: source(), job: b };
        default: return null;
    }
}
async function main() {
    if (cmd === 'run' || cmd === 'stop') {
        if (args.length || !v.source)
            throw new Usage();
        return privateRun(v.source);
    }
    if (cmd === 'status') {
        if (args.length || ((v.job || v.definitions) && (!v.source || v.log)))
            throw new Usage();
        // A source the service has, by its id or its path; any other path is a private run's.
        const service = v.source && !existsSync(homeFiles(home).shared) ? null : new Service(home);
        const steering = service?.steering();
        const source = v.source && steering ? findSource(steering.sources, v.source) : undefined;
        if (v.source && !source)
            return privateRun(v.source);
        if (v.log && v.source)
            throw new Usage();
        return status({ run: service.run, steering: steering, totals: service.settings.resources, presets: service.presets(), deadAfterMs: service.settings.scheduler.engine_dead_after_ms }, source?.id);
    }
    const later = () => (isUp() ? '' : "; the service isn't running, so that is once it starts");
    if (cmd === 'serve') {
        if (args.length)
            throw new Usage();
        const service = new Service(home);
        service.clean();
        return serve({ run: service.run, settings: service.settings, steer: service.steer, answer: service.answer });
    }
    if (cmd === 'register') {
        if (args.length !== 1)
            throw new Usage();
        const s = register(home, args[0], v.offset === undefined ? undefined : number(v.offset, '--offset'));
        console.log(`registered ${s.id} (${s.manifest.name})${later()}`);
        return 0;
    }
    if (cmd === 'unregister') {
        if (args.length !== 1)
            throw new Usage();
        unregister(home, args[0]);
        console.log(`unregistered ${args[0]}`);
        return 0;
    }
    if (cmd === 'restart') {
        if (args.length)
            throw new Usage();
        if (!isUp()) {
            console.error("the service isn't running");
            return 1;
        }
        requestStop(homeFiles(home).run, true);
        console.log('asked to restart: it does once what runs has finished');
        return 0;
    }
    if (cmd === 'submit') {
        if (args.length !== 1)
            throw new Usage();
        return submitJob(args[0]);
    }
    let known;
    const all = () => (known ??= new Service(home).steering().sources);
    const request = requestOf(all);
    if (!request)
        throw new Usage();
    const sources = all();
    let wrong = checkRequest(request, readConfig(home), sources);
    if (!wrong && (request.do === 'retry' || request.do === 'dismiss')) {
        const ref = sources.find((s) => s.id === request.id);
        const s = peekSource(ref.path, ref);
        if (!s || !(request.do === 'retry' ? existsSync(impliedFile(join(s.folders.error, request.job))) : jobsIn(s, 'error').includes(request.job)))
            wrong = `${request.id} has no failed job '${request.job}' (a refused job file is fixed and dropped in again)`;
    }
    if (wrong) {
        console.error(wrong);
        return 1;
    }
    sendRequest(home, request);
    console.log(`asked: ${[cmd, ...args].join(' ')}${later()}`);
    return 0;
}
try {
    process.exitCode = await main();
}
catch (e) {
    console.error(e instanceof Usage ? USAGE : e.message);
    process.exitCode = e instanceof Usage ? 2 : 1;
}

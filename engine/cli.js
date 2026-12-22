#!/usr/bin/env node
// The parallel-pegasus command.
//
// A private run, by a source's path:
//   run --source <path> [settings]      serves that one source, and exits when its jobs are done (0), or something keeps
//                                       them from ever ending (1). Ctrl+C stops it now; unfinished tasks run again next time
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
//   source <id> on|off                  on also lets a source whose prepare failed try again
//   retry <id> <job>                    a failed job goes on from where it failed
//   restart                             once nothing runs
//   status [--log | --source <id> [--job <name> | --definitions]] [--json]
//                                       --log is the end of the engine's log: about every source, so it takes no id
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { lockedFrom, lockHolder, requestStop } from "./control.js";
import { loadSource, peekSource } from "./definitions.js";
import { Engine } from "./engine.js";
import { readJson } from "./files.js";
import { impliedFile } from "./jobs.js";
import { checkRequest, homeFiles, readConfig, register, sendRequest, Service, unregister } from "./service.js";
import { privateSettings } from "./settings.js";
import { readDefinitions, readJob, readLog, readStatus, statusText } from "./status.js";
const USAGE = `usage: parallel-pegasus <command> [--home <path>]
  serve | restart | on | off | preset <name> | limit <resource> <amount> | allow <allowance> on|off
  register <path> [--offset <n>] | unregister <id> | source <id> on|off | retry <id> <job>
  status [--log | --source <id> [--job <name> | --definitions]] [--json]
a private run: run | stop | status --source <path> [--settings <file>] [--resource <name>=<amount>]… [--allow <name>]… [--forbid <name>]… [--job <name> | --log] [--json]`;
const list = { type: 'string', multiple: true, default: [] };
class Usage extends Error {
}
const { values: v, positionals: [cmd, ...args] } = parse();
function parse() {
    try {
        return parseArgs({
            allowPositionals: true,
            options: { source: { type: 'string' }, settings: { type: 'string' }, resource: list, allow: list, forbid: list, job: { type: 'string' }, json: { type: 'boolean', default: false }, definitions: { type: 'boolean', default: false }, log: { type: 'boolean', default: false }, home: { type: 'string' }, offset: { type: 'string' } },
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
function serve(o) {
    const engine = new Engine({ ...o, log: (l) => console.log(l) });
    engine.start();
    process.once('SIGINT', () => engine.abort('interrupted', 130));
    process.once('SIGTERM', () => engine.abort('terminated', 143));
    return engine.done;
}
function status(e, only) {
    if (v.log) {
        const lines = readLog(e.run);
        console.log(v.json ? JSON.stringify(lines, null, 2) : lines.join('\n'));
        return 0;
    }
    if (v.job) {
        const ref = e.steering.sources.find((s) => s.id === only);
        const source = ref && peekSource(ref.path);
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
    const source = loadSource(path, settings);
    const { run } = source.folders;
    const deadAfterMs = settings.scheduler.engine_dead_after_ms;
    const steering = {
        on: true, preset: null, preset_changed: false, limits: settings.resources, allowances: settings.allowances,
        sources: [{ id: source.id, path: source.root, priority_offset: 0, on: true }],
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
    return serve({ run, settings, steer: () => steering, untilDone: true });
}
// ---------- the service ----------
const isUp = () => lockHolder(homeFiles(home).run, readConfig(home).settings.scheduler.engine_dead_after_ms) !== null;
// The request a control command makes, null when it isn't one.
function requestOf() {
    const [a, b] = args;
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
            return { do: 'source', id: a, on: onOff(b) };
        case 'retry':
            takes(2);
            return { do: 'retry', id: a, job: b };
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
        // A source by its registered id is the service's; anything else is a path.
        const hasService = existsSync(homeFiles(home).shared);
        if (v.source && !(hasService && Object.hasOwn(readConfig(home).sources, v.source)))
            return privateRun(v.source);
        if (v.log && v.source)
            throw new Usage();
        const service = new Service(home);
        return status({ run: service.run, steering: service.steering(), totals: service.settings.resources, presets: service.presets(), deadAfterMs: service.settings.scheduler.engine_dead_after_ms }, v.source);
    }
    const later = () => (isUp() ? '' : "; the service isn't running, so that is once it starts");
    if (cmd === 'serve') {
        if (args.length)
            throw new Usage();
        const service = new Service(home);
        return serve({ run: service.run, settings: service.settings, steer: service.steer });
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
    const request = requestOf();
    if (!request)
        throw new Usage();
    const config = readConfig(home);
    let wrong = checkRequest(request, config);
    if (!wrong && request.do === 'retry') {
        const s = peekSource(config.sources[request.id].path);
        if (!s || !existsSync(impliedFile(join(s.folders.error, request.job))))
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

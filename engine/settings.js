// The engine's settings: the machine it may use (resources and allowances) and the scheduler's settings. defaults.json
// holds the defaults and ships with the engine. A private run's come from its `private_run`, then a settings file
// ({ resources?, allowances?, scheduler? }, objects merged key by key), then the command line. The service's machine
// comes from its config (service.ts).
import { join } from 'node:path';
import { readJson } from "./files.js";
import { isObject } from "./definitions.js";
// Light slots stand for nothing the machine has, so their total is only where their limit starts: it may be set higher.
export const openEnded = (resource) => resource === 'light';
const defaults = () => readJson(join(import.meta.dirname, 'defaults.json'));
export const privateSettings = (...over) => settingsFrom(defaults().private_run, ...over);
// A machine and the default timings, with each of `over` laid over them. Throws with every problem.
export function settingsFrom(machine, ...over) {
    const d = defaults();
    const s = { ...machine, scheduler: d.scheduler };
    const problems = [];
    for (const o of over) {
        if (!isObject(o)) {
            problems.push('settings must be an object');
            continue;
        }
        for (const k of Object.keys(o))
            if (!['resources', 'allowances', 'scheduler'].includes(k))
                problems.push(`unknown key '${k}'`);
        s.resources = { ...s.resources, ...o.resources };
        s.allowances = { ...s.allowances, ...o.allowances };
        s.scheduler = { ...s.scheduler, ...o.scheduler };
    }
    for (const [k, n] of Object.entries(s.resources))
        if (!(typeof n === 'number' && n >= 0))
            problems.push(`resources.${k} must be a number, 0 or more`);
    for (const [k, v] of Object.entries(s.allowances))
        if (typeof v !== 'boolean')
            problems.push(`allowances.${k} must be true or false`);
    for (const [k, v] of Object.entries(s.scheduler)) {
        const like = d.scheduler[k];
        if (like === undefined)
            problems.push(`unknown key 'scheduler.${k}'`);
        else if (typeof v !== typeof like || (typeof v === 'number' && !(v >= 0)))
            problems.push(`scheduler.${k} must be ${typeof like === 'number' ? 'a number, 0 or more' : 'true or false'}`);
    }
    if (!(s.scheduler.ready_low >= 1 && s.scheduler.ready_high >= s.scheduler.ready_low))
        problems.push('scheduler.ready_low must be 1 or more, and ready_high at least ready_low');
    if (problems.length)
        throw new Error(`settings: ${problems.join('; ')}`);
    return s;
}

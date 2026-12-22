// A job's layout: its items laid out as the runs the engine turns into tasks. Pure, so the status output can call it.
//
// A job has `pre` and `post` lists of items, and a list per part type that each part of that type runs. An item is:
//   a task      { id, type: <task type>, params?, after? }
//   a batch     a task item with every: n, whose first after is a runner fan-out in the same list: a task per n of
//               that fan-out's tasks as they finish (job-run.ts batch)
//   a fan-out   { id, for_each: <earlier task item>, pipeline: [items], after? }: its pipeline once per entry of that
//               task's result's `list`. One whose pipeline is a single task item of a kept-open worker type is a
//               runner fan-out: its tasks are written a few at a time and its results go in one fan-in file.
//   a repeat    { id, times: "<earlier task item>.<result key>", first?: { <id>: <item> }, pipeline: [items], after? }:
//               its pipeline that many times, in order, the count read once that task is done. Inside it, prev.<id>
//               names the round before's item (in the first round, the item `first` names), and after it,
//               <repeat>.last.<id> names its last round's item (with no rounds, what `first` names).
// `after` names items in the same list or a list around it. Left out, an item waits for the one before it; the first
// part item for the last pre item; the first post item for every part's last item (or the last pre item); the first
// item of a fan-out entry for what the fan-out waits for (so it gets their results); the first item of a repeat's
// round for the round before (round 1: what the repeat waits for). A part item named from post means that item in
// every part. Waiting for a fan-out or repeat means waiting for every task it made.
//
// Keys (and task ids): a job item's is its id, a part item's <part>.<id>; inside a fan-out entry
// <fan-out key>.<entry, from 001>.<id>; inside a repeat round <repeat key>.<round, from 01>.<id>. A runner fan-out's
// tasks are <key>.<entry>.<id> too, and a batch's <key>.<batch, from 001>.
const pad = (n, of, min) => String(n).padStart(Math.max(min, String(of).length), '0');
// Lays out every run the job has so far. `count` gives a fan-out's or repeat's count once it is known (the engine
// keeps them in the job folder); until then its contents aren't laid out. `keptOpen` says a task type runs on a
// kept-open worker. Throws on a name that names nothing.
export function layOut(items, parts, count, keptOpen) {
    const runs = [];
    const repeats = new Map();
    const lookup = (name, f) => {
        for (let x = f; x; x = x.parent) {
            const k = x.names.get(name);
            if (k)
                return k;
        }
        return undefined;
    };
    const resolve = (name, f, where) => {
        if (name.startsWith('prev.')) {
            for (let x = f; x; x = x.parent)
                if (x.prev) {
                    const k = x.prev.get(name.slice(5));
                    if (k)
                        return k;
                    break;
                }
            throw new Error(`${where}: '${name}' names nothing (prev. is for an item of the repeat's round before)`);
        }
        const m = /^([^.]+)\.last\.([^.]+)$/.exec(name);
        if (m) {
            const keys = lookup(m[1], f);
            if (!keys?.length)
                throw new Error(`${where}: '${m[1]}' names no item before it`);
            return keys.flatMap((key) => {
                const rep = repeats.get(key);
                if (!rep)
                    throw new Error(`${where}: '${m[1]}' is not a repeat`);
                const n = count(key);
                if (n === undefined)
                    return [key]; // until its rounds are known, wait for the whole repeat
                if (n > 0)
                    return [`${key}.${pad(n, n, 2)}.${m[2]}`];
                const to = rep.item.first?.[m[2]];
                if (!to)
                    throw new Error(`${where}: '${name}' with no rounds needs first.${m[2]}`);
                return resolve(to, rep.frame, where);
            });
        }
        const k = lookup(name, f);
        if (!k)
            throw new Error(`${where}: '${name}' names no item before it`);
        return k;
    };
    // Lays out one list. `start` is what its first item waits for when it names nothing.
    const list = (its, f, scope, prefix, depth, parent, entry, start) => {
        let before = start;
        for (const it of its) {
            const key = `${prefix}${it.id}`;
            const where = `item ${key}`;
            const after = it.after ? it.after.flatMap((a) => resolve(a, f, where)) : before;
            const inner = it.pipeline ?? [];
            const runnerFanOut = it.for_each !== undefined && inner.length === 1 && !inner[0].pipeline && keptOpen(inner[0].type ?? '');
            const kind = it.times !== undefined ? 'repeat' : it.for_each !== undefined ? (runnerFanOut ? 'runner' : 'fanout') : it.every !== undefined ? 'batch' : 'task';
            let source = null;
            if (kind === 'fanout' || kind === 'runner') {
                const s = resolve(it.for_each, f, where);
                if (s.length !== 1)
                    throw new Error(`${where}: for_each must name one task`);
                source = s[0];
            }
            else if (kind === 'repeat') {
                const [name, field] = it.times.split('.');
                if (!name || !field)
                    throw new Error(`${where}: times must be <task item>.<result key>`);
                const s = resolve(name, f, where);
                if (s.length !== 1)
                    throw new Error(`${where}: times must name one task`);
                source = s[0];
            }
            else if (kind === 'batch') {
                source = after[0] ?? null;
            }
            const n = kind === 'task' || kind === 'batch' ? null : count(key) ?? null;
            const run = { key, id: it.id, kind, item: it, scope, depth, after, source, parent, entry, count: n };
            runs.push(run);
            f.names.set(it.id, [key]);
            if (kind === 'fanout' && n !== null) {
                for (let i = 0; i < n; i++)
                    list(inner, { names: new Map(), prev: null, parent: f }, scope, `${key}.${pad(i + 1, n, 3)}.`, depth + 1, key, { of: source, index: i }, after);
            }
            else if (kind === 'repeat') {
                repeats.set(key, { frame: f, item: it });
                if (n !== null) {
                    let prev = new Map(Object.entries(it.first ?? {}).map(([id, to]) => [id, resolve(to, f, `${where} first.${id}`)]));
                    let end = after;
                    for (let r = 1; r <= n; r++) {
                        const roundFrame = { names: new Map(), prev, parent: f };
                        end = list(inner, roundFrame, scope, `${key}.${pad(r, n, 2)}.`, depth + 1, key, entry, end);
                        prev = roundFrame.names;
                    }
                }
            }
            before = [key];
        }
        return before;
    };
    const pre = { names: new Map(), prev: null, parent: null };
    const lastPre = list(items.pre, pre, 'job', '', 0, null, null, []);
    const partEnds = [];
    const partNames = new Map(); // a part item named from post: that item in every part
    for (const p of parts) {
        const f = { names: new Map(), prev: null, parent: pre };
        const end = list(items.parts[p.type] ?? [], f, p.name, `${p.name}.`, 0, null, null, lastPre);
        if ((items.parts[p.type] ?? []).length)
            partEnds.push(...end);
        for (const [id, keys] of f.names)
            partNames.set(id, [...(partNames.get(id) ?? []), ...keys]);
    }
    const post = { names: new Map(), prev: null, parent: { names: partNames, prev: null, parent: pre } };
    list(items.post, post, 'job', '', 0, null, null, parts.length && partEnds.length ? partEnds : lastPre);
    return runs;
}

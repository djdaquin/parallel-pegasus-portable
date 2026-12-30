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
// `after` names items before it in the same list or a list around it: the item waits for them, and its tasks get their
// results. A part that was cancelled lays out nothing: a name for its items then stands for the other parts' alone, or
// for nothing. Left out or empty, it waits for nothing in its list and gets no results. Without being named, a fan-out or
// repeat also waits for the task it reads from. A part item named from post means that item in every part. Waiting for
// a fan-out or repeat means waiting for every task it made. A runner fan-out waits for its task item's `after` too,
// and its tasks get the results of that one only, as in any fan-out.
// A list starts, whatever its items name: a part's once all of pre is done; post once all of pre and every part is; a
// fan-out's or repeat's pipeline once the fan-out or repeat may start; a repeat's next round once all of the round
// before is done. That start hands no results on.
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
            if (!keys)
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
    // Lays out one list, which starts once `start` is done. Returns the keys of its own runs, not those inside them.
    const list = (its, f, scope, prefix, depth, parent, entry, start) => {
        const keys = [];
        for (const it of its) {
            const key = `${prefix}${it.id}`;
            const where = `item ${key}`;
            const named = (x) => (x.after ?? []).flatMap((a) => resolve(a, f, where));
            let after = named(it);
            let gets = after;
            const inner = it.pipeline ?? [];
            const runnerFanOut = it.for_each !== undefined && inner.length === 1 && !inner[0].pipeline && keptOpen(inner[0].type ?? '');
            const kind = it.times !== undefined ? 'repeat' : it.for_each !== undefined ? (runnerFanOut ? 'runner' : 'fanout') : it.every !== undefined ? 'batch' : 'task';
            if (kind === 'runner') {
                gets = named(inner[0]);
                after = [...new Set([...after, ...gets])];
            }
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
            const run = { key, id: it.id, kind, item: it, scope, depth, after, gets, start, source, parent, entry, count: n };
            runs.push(run);
            f.names.set(it.id, [key]);
            if (kind === 'fanout' && n !== null) {
                for (let i = 0; i < n; i++)
                    list(inner, { names: new Map(), prev: null, parent: f }, scope, `${key}.${pad(i + 1, n, 3)}.`, depth + 1, key, { of: source, index: i }, []);
            }
            else if (kind === 'repeat') {
                repeats.set(key, { frame: f, item: it });
                if (n !== null) {
                    let prev = new Map(Object.entries(it.first ?? {}).map(([id, to]) => [id, resolve(to, f, `${where} first.${id}`)]));
                    let before = [];
                    for (let r = 1; r <= n; r++) {
                        const roundFrame = { names: new Map(), prev, parent: f };
                        before = list(inner, roundFrame, scope, `${key}.${pad(r, n, 2)}.`, depth + 1, key, entry, before);
                        prev = roundFrame.names;
                    }
                }
            }
            keys.push(key);
        }
        return keys;
    };
    const pre = { names: new Map(), prev: null, parent: null };
    const preKeys = list(items.pre, pre, 'job', '', 0, null, null, []);
    const partKeys = [];
    const partNames = new Map(); // a part item named from post: that item in every part
    for (const p of parts) {
        if (p.cancelled) {
            for (const { id } of items.parts[p.type] ?? [])
                if (!partNames.has(id))
                    partNames.set(id, []);
            continue;
        }
        const f = { names: new Map(), prev: null, parent: pre };
        partKeys.push(...list(items.parts[p.type] ?? [], f, p.name, `${p.name}.`, 0, null, null, preKeys));
        for (const [id, keys] of f.names)
            partNames.set(id, [...(partNames.get(id) ?? []), ...keys]);
    }
    const post = { names: new Map(), prev: null, parent: { names: partNames, prev: null, parent: pre } };
    list(items.post, post, 'job', '', 0, null, null, [...preKeys, ...partKeys]);
    return runs;
}

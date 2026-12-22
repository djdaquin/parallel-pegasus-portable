# The operators

An item is a task, or one of these. Everything a job can do is a mix of them.

## Which one

| You want | Use |
|---|---|
| Wait for certain items, or run items side by side | [`after`](#after) |
| The same steps for each entry of a list an earlier task made | [`for_each`](#for_each-a-fan-out) |
| Handle a big fan-out's results a group at a time, while the rest still run | [`every`](#every-a-batch) |
| The same steps several times, each round building on the last | [`times`](#times-a-repeat) |
| The round before, or the last round | [`prev.<id>`](#prev-and-first), [`<repeat>.last.<id>`](#last) |
| The same steps for things known when the job is written | Not an operator: [parts](jobs.md#pre-parts-and-post) |

In every example here `plan`'s result is `{ "list": ["a", "b", "c"], "rounds": 2 }`, `measure` runs on a kept-open worker, and below each kind are the ids of the tasks it makes.

## after

`"after": ["x", "y"]`: wait until **all** of these are done, and get their results in this order.

**An item waits only for what it names.** The order of a list means nothing: without `after`, or with an empty one, an item starts as soon as its list does, beside the others, and gets no results. So steps that go one by one each name the one before:

```json kinds/side-by-side.json
{
  "pre": [
    { "id": "plan", "type": "plan" },
    { "id": "left", "type": "work", "after": ["plan"] },
    { "id": "right", "type": "work", "after": ["plan"] },
    { "id": "join", "type": "note", "after": ["left", "right", "plan"] }
  ]
}
```

```ids side-by-side
plan left right join
```

`left` and `right` both name `plan`, so they run together after it. `join` waits for both, and names `plan` too because it wants its result.

- **What it can name:** items **before** it in its own list, and in a list around it. A part item can name `pre`'s; a `post` item can name `pre`'s and the parts'. Items of another part, or inside a fan-out or repeat it isn't in, can't be named.
- **From `post`, a part item's name means that item in every part.**
- **Naming a fan-out, batch or repeat** waits for every task it makes, and gets all their results.
- **A forgotten `after` isn't an error:** the task just starts too early, or finds no results. Check each item for what it reads.
- The job isn't done until every item is, also one that nothing waits for.

### When a list starts

Nothing in a list starts before the list does, whatever its items name:

| List | Starts when |
|---|---|
| `pre` | The job does |
| A part's | All of `pre` is done |
| `post` | All of every part is done (with no parts, all of `pre`) |
| A fan-out's pipeline | What the fan-out names, and the task it reads its list from, are done |
| A repeat's pipeline | Round 1: what the repeat names, and the task it reads its count from, are done. Then: all of the round before is |

That wait gives no results: a part item that wants `plan`'s names `plan`.

## for_each: a fan-out

`{ "id", "for_each": "<task item>", "pipeline": [items], "after"? }`: runs its pipeline once for **each entry of that task's `list`**, side by side.

```json kinds/fan-out.json
{
  "pre": [
    { "id": "plan", "type": "plan" },
    { "id": "each", "for_each": "plan", "pipeline": [
      { "id": "make", "type": "work" },
      { "id": "check", "type": "note", "after": ["make"] }
    ] },
    { "id": "summary", "type": "note", "after": ["each"] }
  ]
}
```

```ids fan-out
plan
each.001.make each.001.check
each.002.make each.002.check
each.003.make each.003.check
summary
```

- Each task gets its entry as `task.entry`. An entry can be any JSON.
- Entries don't wait for each other: `each.002.check` waits only for `each.002.make`.
- `summary` names `each`, so it waits for all of them and gets every task's result, `make`'s and `check`'s.
- `for_each` names one task, which must be before it. The fan-out waits for that task without an `after`, and for anything its `after` names as well.
- **The fan-out's `after` gives its tasks no results.** An item in the pipeline that wants some names them itself, `plan` too. This is so for a runner fan-out's task as well.
- An empty list is fine: the fan-out is done at once. A result **without** a `list` fails the job.

**A runner fan-out** is one whose pipeline is a single task of a [kept-open worker type](workers.md#a-kept-open-worker). It is written the same way but is made for thousands of short tasks: they have no folders, and their results are lines in one file, the **fan-in**. A task that names it gets **one** dep for the whole fan-out, read with `readFanIn(task, dep)`: a line per entry, with `i`, `entry` and `result`.

## every: a batch

`"every": n` on a task item: one task per `n` **finished** tasks of a runner fan-out, made **while the rest still run**. Use it to store or add up results as they come.

```json kinds/batch.json
{
  "pre": [
    { "id": "plan", "type": "plan" },
    { "id": "runs", "for_each": "plan", "pipeline": [{ "id": "one", "type": "measure" }] },
    { "id": "store", "type": "note", "after": ["runs"], "every": 2 },
    { "id": "summary", "type": "note", "after": ["store"] }
  ]
}
```

```ids batch
plan
runs.001.one runs.002.one runs.003.one
store.001 store.002
summary
```

- Its **first** `after` must be a **runner** fan-out in the same list. Anything else is refused.
- It doesn't wait for that fan-out, but it does wait for anything else its `after` names.
- Each batch's first dep is its own `n` lines, read with `readFanIn`. `task.entry` is `{ batch, tasks }`: its number from 0, and how many lines it has.
- Lines come in the order the tasks **finished**, not the list's order.
- The last batch holds what is left, so it may be smaller. `"every": 1` is a task per result.
- `every` counts results. It isn't a timer, and it doesn't mean every n-th entry.

## times: a repeat

`{ "id", "times": "<task item>.<result key>", "first"?, "pipeline": [items], "after"? }`: runs its pipeline that many times, **one round after another**.

```json kinds/rounds.json
{
  "pre": [
    { "id": "plan", "type": "plan" },
    { "id": "round", "times": "plan.rounds", "first": { "cut": "plan" }, "pipeline": [
      { "id": "runs", "for_each": "prev.cut", "pipeline": [{ "id": "one", "type": "measure" }] },
      { "id": "store", "type": "note", "after": ["runs"], "every": 2 },
      { "id": "cut", "type": "plan", "after": ["store", "prev.cut"] }
    ] },
    { "id": "summary", "type": "note", "after": ["round.last.cut"] }
  ]
}
```

```ids rounds
plan
round.01.runs.001.one round.01.runs.002.one round.01.runs.003.one
round.01.store.001 round.01.store.002
round.01.cut
round.02.runs.001.one round.02.runs.002.one round.02.runs.003.one
round.02.store.001 round.02.store.002
round.02.cut
summary
```

Each round measures what the round before kept, then cuts the list again. This is every operator at once, and worth reading until each id is clear.

- The repeat waits for the task it reads its count from without an `after`.
- The count is read **once**, when that task is done, and must be a whole number, 0 or more. A repeat can't stop early: give the later rounds an empty list instead.

### prev and first

- **`prev.<id>`**, inside a repeat, is that item in the round before. It works in `after` and in `for_each`.
- **`first`** says what `prev.<id>` means in round 1, where there is no round before: `"first": { "cut": "plan" }` makes round 1's `prev.cut` the `plan` task. What it names should give the same result keys as the item it stands in for.
- An item of the repeat's **own** round is named by its plain id.

### last

- **`<repeat>.last.<id>`**, after a repeat, is that item in its last round. Naming just the repeat waits for the same, but gets every round's results.
- With 0 rounds it means what `first` names, so give `first` an entry for **every** id used with `last`. A missing one is found only when a job has 0 rounds, and fails that job.
- From `post`, for a repeat in a part, it is the last round of every part.

## What may hold what

| Inside | Task | Runner fan-out | Fan-out | Batch | Repeat |
|---|---|---|---|---|---|
| `pre`, a part's list, `post` | yes | yes | yes | yes | yes |
| A fan-out's pipeline | yes | no | no | no | no |
| A repeat's pipeline | yes | yes | yes | yes | no |

A kept-open worker's task may **only** be the single item of a fan-out. For just one such task, fan out over a list of one entry.

Need a fan-out in a fan-out? Have one task make the flat list of every pair, or make the outer level the job's parts.

## Task ids

An id is the task's place in the job, so it says where the task came from and never changes on a restart:

| Task | Id |
|---|---|
| In `pre` or `post` | `<id>` |
| In a part | `<part>.<id>` |
| In a fan-out | `<fan-out>.<entry, from 001>.<id>` |
| A batch | `<id>.<batch, from 001>` |
| In a repeat | `<repeat>.<round, from 01>.<id>` |

They nest: `one.round.02.runs.017.one` is part `one`, round 2, entry 17.

## When a kind is refused

| Message | Usually |
|---|---|
| `names no item before it` | A typo, an item further down, or one inside a fan-out or repeat |
| `prev. is for an item of the repeat's round before` | `prev.` outside a repeat, or `first` lacks that id |
| `is not a repeat` | `.last.` on something else |
| `must be the only item of a fan-out` | A kept-open worker's task used as a plain item |
| `every batches its first after, which must be…` | `every` on an ordinary fan-out, or the fan-out isn't first in `after` |
| `a fan-out holds no fan-out or repeat of its own` | See [what may hold what](#what-may-hold-what) |

# What a job is made of

## From a job file to tasks

1. Someone drops a **job file** into the source's `in` folder: a kind, and what this job wants different.
2. The source's **intake** turns it into the **implied job**: every default filled in, every sweep written out as parts, the kind's items copied in. The engine reads only this from here on, so editing a kind never changes a job already taken in.
3. The engine **lays out** the items as tasks, and makes each task once everything it waits for is done.
4. When every task is done the job is done. Once a task has failed for good, nothing more of the job starts and it goes to `error`.

What a job file may say is the source's own business. Words such as a sweep, or an item that is there only under some condition, are intake's: the engine has no such operators.

## Kind, part, item, task

| Word | What |
|---|---|
| **Kind** | A sort of job: `<kind>.json`, with its lists of items |
| **Part** | One of the things a job is about. It has a name, a type and its own fields |
| **Item** | One entry of a list: a task, or an operator that makes many |
| **Task type** | How a task runs: its worker, what it takes, its time limit and retries. `<type>.json` |
| **Task** | One run of a task type at one place in the job |

## pre, parts and post

```json kinds/shape.json
{
  "pre": [{ "id": "plan", "type": "plan" }],
  "parts": {
    "scene": { "pipeline": [
      { "id": "draw", "type": "work", "after": ["plan"] },
      { "id": "check", "type": "note", "after": ["draw"] }
    ] }
  },
  "post": [{ "id": "summary", "type": "note", "after": ["check"] }]
}
```

- **`pre`** runs once, first. The parts start when all of it is done.
- **`parts`** has a list per **part type**. Every part of the job runs its type's list, side by side with the other parts.
- **`post`** runs once, after every part.

They are three lists of the same kinds of item. `pre` and `post` belong to the job, not to separate jobs.

A job with two parts of type `scene`, named `one` and `two`, makes:

```ids shape
plan
one.draw one.check
two.draw two.check
summary
```

`one.draw` and `two.draw` both wait only for `plan`, so they run at the same time if they fit. `summary` waits for both parts, and gets the results of `one.check` and `two.check`.

A job needn't have parts: a kind with only `pre` is fine. In a kind a part type is `{ "pipeline": [items] }`, or the list itself; in the implied job (`items.parts.<type>`) it is always the list itself.

## A task item

```json
{ "id": "draw", "type": "work", "params": { "quality": "high" }, "after": ["plan"] }
```

| Field | What |
|---|---|
| `id` | Its name in this list: letters, digits, `-` and `_`, not `prev` or `last` |
| `type` | The task type |
| `params` | Fixed values for this item's script. Two items may share a type with different params |
| `after` | What it waits for in its list, and whose results it gets ([operators](operators.md#after)) |
| `every` | Makes it a batch ([operators](operators.md#every-a-batch)) |

## What a task gets

| Field | What |
|---|---|
| `params` | Its item's |
| `settings`, `carried` | The job's, the same for every task |
| `part` | Its part with all its fields, or null in `pre` and `post` |
| `entry`, `entry_index` | Inside a fan-out: its entry of the list, and the entry's place from 0 |
| `deps` | The results of what its `after` names, in that order |
| `try` | Which try this is, from 1 |
| `folders` | `source`, `work` (its own folder, where it starts), `try` (this try's log and result), `scratch` (its worker's, kept between tasks) |

**`after` is also how data flows.** A task sees only the results of what it names. If it needs the plan's numbers as well as the last step's, name both, also when the plan is in `pre` and sure to be done.

## What a task answers

```ts
import { runTask, BadInput } from 'parallel-pegasus/task';

await runTask((task) => {
  const plan = task.deps.find((d) => d.item === 'plan')?.result;
  if (!plan) throw new BadInput('there is no plan'); // can never work: not retried
  return { frames: 120, list: ['a', 'b', 'c'], rounds: 2 };
});
```

- What it returns is its **result**. Any later task that names it gets it.
- `list` is the one name the engine reads: it feeds a fan-out. A repeat reads whichever key its `times` names.
- Throwing fails the try; the task is tried again as often as its type's `retries` allows.
- Keep results small. Leave large files where the source keeps them and return their paths.
- Another language: read the task file, and write `result.json` in the try folder, last: `{ "ok": true, … }` or `{ "ok": false, "error": "…" }`.

A task never adds tasks. More work comes only from an operator, whose list or count an earlier task gave.

# What a job is made of

## From a job file to tasks

1. Someone drops a **job file** into the source's `in` folder: a kind, and what this job wants different.
2. The source's **intake** turns it into the **implied job**: every default filled in, every sweep written out as parts, the kind's items copied in. The engine reads only this from here on, so editing a kind never changes a job already taken in.
3. The engine **lays out** the items as tasks, and makes each task once everything it waits for is done.
4. When every task is done the job is done. Once a task has failed for good, nothing more of the job starts and it goes to `error`. With the manifest's `"on_failed_task": "finish_what_can"`, everything that doesn't wait for that task runs first.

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

## Cancelling parts

To drop parts of a job that is already in the queue, write a file of any name ending in `.json` to the `cancel` folder in the source's `run` folder, under a temporary name first and then renamed:

```json
{ "job": "tuesday", "parts": ["two"] }
```

A part that hasn't started is dropped; one that has plays to its end. `post` still runs, with the results of the parts that are left, so a script there must cope with fewer of them, or none.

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
| `cancelled_parts` | The names of the job's parts that were [cancelled](#cancelling-parts) |
| `try` | Which try this is, from 1 |
| `job`, `job_dir` | The job's name, and [its folder](#the-jobs-folder) |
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
- Keep results small. Leave large files in [the job's folder](#the-jobs-folder), or where the source keeps them, and return their paths.
- Another language: read the task file, and write `result.json` in the try folder, last: `{ "ok": true, … }` or `{ "ok": false, "error": "…" }`.

## The job's folder

Every task of a job is told the job's folder: `job_dir` in what it is given (`task.job_dir`, or `job.input.job_dir` in a runner), and `{job_dir}` in a task's command or `task.env`. It is where tasks leave files for each other, and the source names what it puts there: `parts/`, `finished_games/`.

- **These names at its top are the engine's:** `job.json`, `implied_job.json`, `tasks/`, `tasks.jsonl`, `fan_in/`, `work/`, `error.txt`, `dismissed`, `stopped` and `cancelled`. Never write there, except in the task's own folders. Everything else is the source's: put it in folders of its own.
- **Write under a temporary name, then rename.** A try can be ended at any point, and the next one must not take half a file for a whole one.
- **One writer per file.** Name a file after its task or entry, so tasks that run side by side never write the same one, and a retry replaces its own.
- **Keep paths relative to it.** The folder moves when the job fails, is retried or ends, so a full path in a result or a file goes stale. Join it to the folder the task was given.
- **It doesn't outlast the job** unless the manifest has a `done` folder. A late task copies what must be kept to where the source keeps it.

## More tasks

A task never adds tasks. More work comes only from an operator, whose list or count an earlier task gave.

# Workers

A task type says which **worker** runs it. The engine starts workers as they are needed and ends them when idle: a source never starts, counts or stops one.

## Which one

| Worker | What it is | Use it for |
|---|---|---|
| `process` (the default) | A new process per task. The task type says what it takes | Most work: anything that runs much longer than it takes to start |
| `light` | The same, but it takes only one of the machine's few light slots | Plans, cuts, summaries: seconds of work, little memory. It never waits behind heavy work |
| **One-task worker type** | A new process per task, with the cost written once for several task types | Several task types that run the same heavy program |
| **Kept-open worker type** | One process that stays open and runs task after task | Many short tasks that share a slow start: a program, a model or a large file to load |

Keep a worker open only when starting costs about as much as the work, and there are many tasks. It is more code, its tasks have no folders of their own, only [the job's](jobs.md#the-jobs-folder), and it holds what it takes for as long as it lives, also while it waits.

## Task types

```json tasks/plan.json
{ "doc": "Decides what to do.", "worker": "light", "timeout_s": 60, "retries": 1 }
```

```json tasks/note.json
{ "doc": "Adds up results.", "worker": "light", "timeout_s": 60, "retries": 1 }
```

```json tasks/work.json
{ "doc": "Heavy work in a process of its own.", "takes": { "threads": 2, "memory_gb": 1 }, "timeout_s": 600, "retries": 1 }
```

| Field | What |
|---|---|
| `takes` | What one task uses while it runs, in the machine's resource names (`threads`, `memory_gb`, `gpu`, `gpu_memory_gb`, `nvenc`) or the source's own counters. Only on a `process` type |
| `needs` | Allowances that must be on: `can_appear_on_desktop` if it opens a window, `can_take_focus` if it takes the keyboard |
| `timeout_s` | How long a try may run before it and everything it started is killed. Set it far above the longest run you expect: it is there for a task that hangs. If one reaches it, fix the cause |
| `retries` | Failed tries allowed after the first |
| `low_priority` | Runs at low process priority |
| `priority_adjust` | Added to the job's priority for this type's tasks: above 0 for a short step that frees something, below 0 for one that may wait for the job's others. It counts against every project's tasks, so keep it small |
| `disk_gb` | The most one task writes, less what it deletes, for types that write gigabytes. It starts only when its drive has the room |
| `exclusive` | Runs with nothing else on the whole machine, other projects included. For timing tests only |

- **Measure `takes`, don't guess,** and give what it really uses. How many run at once follows from that. A number made bigger to hold others back also holds back other projects.
- **When how much is written varies,** let the task that makes a fan-out's list give each entry a `disk_gb` of its own. It replaces the type's, for tasks of types that have one. A step that frees more than it writes gets no `disk_gb`, or a full drive would stop the very task that empties it.
- **When a job's settings change what a type takes,** intake writes the other numbers into that job's copy of the type (`task_types` in the implied job).
- **"Only one at a time"** for something the source alone shares, such as one writer to its results, is a counter: `"counters": { "writer": 1 }` in the manifest, and `"writer": 1` in `takes`.
- What a task takes doesn't limit it: tell the program itself how many threads to use.

## Worker types

They are defined in the manifest, `parallel_pegasus.source.json`:

```json parallel_pegasus.source.json
{
  "worker_types": {
    "converter": { "takes": { "threads": 1, "memory_gb": 1 } },
    "meter": { "takes": { "threads": 1, "memory_gb": 1 }, "command": ["node", "meter.ts"], "linger_s": 5 }
  }
}
```

**With a `command` it is kept open; without, it is one-task.** The worker type says what is taken, so its task types have no `takes`:

```json tasks/convert.json
{ "doc": "On the one-task worker type.", "worker": "converter", "timeout_s": 300, "retries": 1 }
```

```json tasks/measure.json
{ "doc": "On the kept-open worker type.", "worker": "meter", "share": 0.25, "timeout_s": 30, "retries": 1 }
```

## A kept-open worker

Its `command` starts a **runner**: a program of the source's that opens what is slow to open, then answers tasks until it is told to end. `runRunner` does the talking:

```ts meter.ts
import { runRunner, BadInput } from 'parallel-pegasus/task';

await runRunner({
  // Once, when the worker starts: whatever is slow to open.
  open: async () => ({ count: 0 }),
  // Before a job's first task here: things its tasks share, kept in job.kept.
  job: (job) => { job.kept.scale = Number(job.input.settings.scale ?? 1); },
  // One task. `entry` is its entry of the fan-out's list.
  task: async (job, entry, at, kit) => {
    if (typeof entry !== 'string') throw new BadInput(`entry ${at.i} must be a text`);
    kit.count++;
    return { size: entry.length * (job.kept.scale as number) };
  },
  // When the worker ends.
  close: () => {},
});
```

In a kind, its tasks are the single item of a fan-out ([runner fan-out](operators.md#for_each-a-fan-out)), usually with [`every`](operators.md#every-a-batch) after it to keep results as they come.

### The two numbers

- **`share`** (task type): how much of one worker a task fills. A worker is given the next task, whatever its share, while what it holds adds up to less than 1. With 0.25 it holds up to four tasks. It still runs them **one at a time**; the rest are waiting in it, so it never sits idle between tasks. With 1 or more, nothing waits behind the task while it runs. A larger share also starts another worker sooner. A fair start: a task's time divided by the worker's start time, which may be above 1.
- **`linger_s`** (worker type): how long the last worker stays open with nothing to do, in case more comes. About its start time is enough: meanwhile it holds what it takes.

How many workers there are isn't a setting: another starts when tasks are ready that none has room for, and what it takes fits.

### What to expect of it

- **Many jobs, one worker.** It may hold tasks of several jobs and of every task type of its worker type. Keep per-job things in `job.kept`, not in globals. `job.input` has the job's `settings`, `carried`, `part` and `params`, and its `type` tells task types apart.
- **It is a program of the source's, started from the source's root.** Its tasks have no work or try folder. They share files with the job's other tasks in `job.input.job_dir`, [the job's folder](jobs.md#the-jobs-folder). For files of its own, pass `{scratch}` in its command.
- **Standard output is for answers only.** `runRunner` sends `console.log` to the log; a program the runner starts must not write to the runner's standard output.
- **`timeout_s` is how long it may hold tasks without finishing one.** Then it is killed.
- **When it dies,** the task it was running counts a failed try, the others go back uncounted, and another worker starts. So one bad entry can't lose the rest, but a task must be safe to run twice.
- **It makes way.** When more urgent work, of this project or another, needs what it takes, it is given nothing more, finishes what it holds and ends. Nothing in the source needs to handle that.
- **Close properly.** When its input closes, `runRunner` finishes what it holds and calls `close`: end any program it started there.

In another language: read one JSON message per line on standard input, answer one line per task on standard output, and exit when the input closes. The messages are at the top of `task` in the package's `engine/` folder.

### Before making one

1. Time one start and one task. If a task takes many times longer than a start, use `process`.
2. Check the work can be repeated in one process: no leftovers from one task change the next.
3. Try it with a private run of a few entries, then with one entry that throws and one that hangs.

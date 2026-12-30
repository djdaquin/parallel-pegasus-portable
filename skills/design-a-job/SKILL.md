---
name: design-a-job
description: How jobs are built on Parallel Pegasus, the queue service that shares one PC between projects. Use when planning, writing, changing or explaining a job kind, its items (pre, parts, post, after, for_each, every, times, first, prev, last), its task types, or a worker type (process, light, one-task, or one kept open between tasks), or when asked how work should be split into tasks.
---

# Design a job

For work in a project that brings jobs to Parallel Pegasus (a **source**). Moving a project onto it in the first place, its manifest and its intake: [become-a-source](../become-a-source/SKILL.md).

The guide is three files beside this one. Read what the question needs, not all of it:

| Question | Read |
|---|---|
| What is a job made of? What do `pre`, `parts` and `post` do? What does a task get and answer? | [jobs.md](jobs.md) |
| What runs after what? How do I run something per entry, per batch, or in rounds? What does this kind do? | [operators.md](operators.md) |
| Which worker should run this? How do I keep a program open between tasks? What should it take? | [workers.md](workers.md) |

New to it: read `jobs.md`, then `operators.md`, before writing or explaining a kind. The exact fields are in the headers of `definitions` and `layout` in the package's `engine/` folder; if the guide and a header disagree, the header is right.

## To explain a kind

1. Write out what each item waits for. It is what its `after` names, plus [what its list waits for](operators.md#when-a-list-starts).
2. Name each item's operator, and where its list or count comes from.
3. Look up each task type's worker.
4. Say it in order: what runs first, what runs side by side, what everything waits for. For a job that has run, `npx parallel-pegasus status --source . --job <name>` gives its real tasks.

## To design a kind

1. **List the steps,** what each reads and what it leaves. Files they share go in [the job's folder](jobs.md#the-jobs-folder), written under a temporary name and then renamed.
2. **Place them:** once before everything (`pre`), once per part (`parts`), once at the end (`post`).
3. **Split where it helps.** A task is what is retried, timed out and scheduled as one. Split work that can run side by side, or that would be costly to lose. Don't split work shorter than starting its process, unless a kept-open worker runs it.
4. **Pick the operator** for each split ([which one](operators.md#which-one)) and the worker for each task type ([which one](workers.md#which-one)).
5. **Check it:** loading the source checks every kind and reports every mistake at once. Then run a small job in a private run, and compare its task ids with the ones you expected.
6. **Does it need a check job?** Usually not. Propose one only if the kind uses the engine in a way no check goes through, such as the project's first kept-open worker, and keep it tiny ([how](../become-a-source/SKILL.md#keep-check-jobs)).

If a design needs something no operator does, say so and stop. Don't write a task that starts other tasks, waits for them, or drops job files to get round it: the queue can't see that work.

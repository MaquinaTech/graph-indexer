---
name: code-structure
description: Exact answers about how this repository's code is connected, from graph-indexer's local index. Use it to find every use or caller of a function, method or class, to see what a change would affect before editing shared code, and to check unfinished edits. Prefer it to text search when several things share a name.
---
# Code structure with graph-indexer

graph-indexer keeps a local index of the repository that binds each use of a name to its definition, so
methods that only share a name are kept apart. This plugin holds instructions only; graph-indexer itself
is installed by the user.

## Before the first question

Run `graph-indexer --version`.

- If it works, use the commands below from the repository root.
- If it does not, but this session already has graph-indexer's own tools, use those: they answer the same questions.
- If there is neither, say in one sentence that graph-indexer is not set up here, give the user this link,
  https://github.com/MaquinaTech/graph-indexer#quick-start, and go on with the usual search tools. Leave the
  installation to the user.

## What to ask

| Question | Command |
| - | - |
| Every use of a function, method or class | `graph-indexer refs Class.method` |
| Calls only, without tests | `graph-indexer refs Class.method --kind call --no-tests` |
| Classes that extend or implement a type | `graph-indexer refs Name --kind inherit` |
| Callers of callers | `graph-indexer callgraph Class.method --direction callers --depth 2` |
| What a change reaches, and the tests to run | `graph-indexer impact --symbols A,B` |
| A definition | `graph-indexer read Class.method` |
| Whether the uncommitted edits left something undone | `graph-indexer check` |

When a name is ambiguous, write it as `path:Name`.

## How to use the answers

- Each list says whether it is complete. When it is, do not search for the same thing again.
- When something is reported as unresolved, such as a call through a name built at run time, read that code.
- Before changing a signature or the behaviour of shared code, ask what the change reaches. After the
  edits, run the check.
- For a question that only needs the list, the `code-structure` sub-agent can answer it on a smaller model.

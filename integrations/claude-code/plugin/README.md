# graph-indexer for Claude Code

Claude finds code by searching for text, so methods that only share a name get mixed up and a caller is easy to miss.
graph-indexer keeps an index of your repository's definitions, references, imports and calls, and gives Claude exact answers
from it: who uses this method, what calls it, what a change would affect, and whether an unfinished edit left something broken.
It reads TypeScript, JavaScript, Python, Go, Java, Kotlin, C#, Rust, C, C++, PHP, Ruby, Scala and more.

Install it in Claude Code 2.1.275 or later:

```text
/plugin install graph-indexer --marketplace MaquinaTech/graph-indexer
```

## Try it

Open a git repository and ask, for example:

- "Which places call `OrderService.cancel`? Leave out the tests."
- "I want to add a parameter to `parseConfig`. What would I have to change, and which tests cover it?"
- "Check my uncommitted changes: did I leave any caller broken?"

The index is built the first time and kept up to date from then on.

## Requirements

Node.js 22.23.5 or later in the 22 line, 24.22.3 or later in the 24 line, or 26.13.1 or later, as `node` on your PATH. Nothing
else is installed: the code is in this plugin, and it has no dependencies.

## What it contains

- **A local MCP server** (`node app/bin/graph-indexer.mjs serve`), which answers from the index. Its tools only read, except
  `rename_symbol`, which edits files of the repository when Claude asks it to apply a rename; Claude Code asks you first, by your
  permission settings.
- **A sub-agent, `code-structure`**, on a small model, for questions about who uses what. It is told to change nothing and does not
  have Claude Code's editing tools; it does have the shell and the tools of the server.
- **Hooks, at three moments.** When a session starts, one notes the commit and which files were already edited, and builds the index in the
  background. After an editing tool, a shell command or a tool of an MCP server, one notes that Claude acted, without holding it up.
  When Claude is about to finish after changing code, one reminds it, once in the session, to go over the change against your
  request; it says nothing if Claude changed no code.

## What it reads, writes and sends

- It sends nothing. There is no telemetry, no account and no network access. (The code has one optional command that downloads a
  search model from huggingface.co, `semantic install`. Nothing in the plugin runs it.)
- It works in every git repository you open Claude Code in, and does nothing in other folders. To keep it out of a repository, disable
  the plugin in that project's settings.
- It reads the files of the repository you open, and runs `git` to read its state and history. It never runs the repository's code.
- It writes the index in `.graph-indexer/`, in the repository, which git ignores. Delete that folder at any time.
- The hooks keep the notes above (a commit, hashes of files, whether Claude acted) in a folder of the temporary directory
  that only you can open, where they stay until your system clears it. They do not read the transcript of the conversation. The last one looks at how Claude's final message
  ends, to stay silent when it is a question to you, and does not keep it.
- A background process may keep the index open for the hooks, on a local socket only your user can reach: in `.graph-indexer/`, in the
  temporary directory when that path is too long, or on Windows a named pipe whose id is kept in `%LOCALAPPDATA%\graph-indexer`. It
  ends after 30 minutes without use.

## If something does not work

- The server does not connect: run `node --version` and compare it with the versions above, then restart Claude Code.
- The tools say that the folder is not in a git repository: run `git init` in it and restart Claude Code.
- Tools listed twice: the repository was also set up with `graph-indexer init`. Keep one of the two.
- To turn it off, disable the plugin in `/plugin`.

The source, the measurements and the security notes are at https://github.com/MaquinaTech/graph-indexer, and problems go to
https://github.com/MaquinaTech/graph-indexer/issues. The licence is MIT. The parsers in `app/vendor` are third-party WebAssembly
builds; `app/vendor/grammars/manifest.json` says where each comes from and gives its SHA-256.

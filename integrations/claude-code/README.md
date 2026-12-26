# graph-indexer for Claude Code

Teaches Claude Code to use [graph-indexer](https://github.com/MaquinaTech/graph-indexer), a local index of
your code that tells apart things that only share a name. With it, Claude can list exactly where a
function is used, who calls it, what extends a class, what a change would reach and which tests cover it.

## What is in the plugin

- **A skill, `code-structure`**: when to ask the index, and how.
- **A sub-agent, `code-structure`**: answers those questions on a small model and returns only the list.

The plugin is text only. It has no hooks, no server and no program, and it installs nothing.

## Before you use it

graph-indexer is a separate, open-source program that you install yourself. Follow its
[quick start](https://github.com/MaquinaTech/graph-indexer#quick-start) in the repository you work on. Until
then, the skill says that it is not set up, and Claude goes on with its usual search tools.

**If you come from version 3.0.0 of this plugin:** that version started graph-indexer for you. This one does
not, so follow the quick start once in each repository where you want to keep using it.

## Try it

- "Where is `Cart.total` called? Leave the tests out."
- "What would break if I change the signature of `parseConfig`?"
- "Which classes implement `Storage`, directly or not?"
- "Check whether my uncommitted changes left a caller behind."

## What it runs and what it sends

The plugin itself sends nothing. When graph-indexer is set up, Claude runs it on your machine, where it
reads your repository and keeps the index in the `.graph-indexer/` folder there. See
[privacy and security](https://github.com/MaquinaTech/graph-indexer#privacy-and-security).

## Help

- The skill says graph-indexer is not set up: follow the quick start, then restart Claude Code.
- Anything else: [open an issue](https://github.com/MaquinaTech/graph-indexer/issues).

MIT license.

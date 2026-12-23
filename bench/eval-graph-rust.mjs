#!/usr/bin/env node
/**
 * Reference accuracy for Rust against rust-analyzer (bench/judges/rust.mjs); options and rows in bench/grade.mjs.
 * `--features full` (or `all`) analyses with those cargo features instead of the defaults, for a crate such as tokio whose
 * default feature set is empty.
 *
 *   node bench/eval-graph-rust.mjs [--fixture rust] [--scope src/] [--n 150] [--features F] [--rust-analyzer rust-analyzer]
 */
import * as rust from './judges/rust.mjs';
import { grade, finish, opt } from './grade.mjs';

finish(await grade(rust, { fixture: 'rust', kinds: 'function,method,struct,enum,trait', options: { features: opt('--features'), rustAnalyzer: opt('--rust-analyzer', 'rust-analyzer') } }));

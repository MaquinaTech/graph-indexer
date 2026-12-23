#!/usr/bin/env node
/**
 * Reference accuracy for Python against pyright (bench/judges/python.mjs); options and rows in bench/grade.mjs.
 *
 *   node bench/eval-graph-python.mjs [--fixture fastapi] [--scope fastapi/] [--n 150] [--pyright pyright-langserver]
 */
import * as python from './judges/python.mjs';
import { grade, finish, opt } from './grade.mjs';

finish(await grade(python, { fixture: 'fastapi', scope: 'fastapi/', kinds: 'function,method,class', options: { pyright: opt('--pyright', 'pyright-langserver') } }));

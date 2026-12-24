#!/usr/bin/env node
/**
 * Reference accuracy for TypeScript against the compiler (bench/judges/typescript.mjs); options and rows in bench/grade.mjs.
 * A monorepo whose packages carry their own path aliases sets its program with GI_TSCONFIG (bench/agentic/tsconfig.mjs).
 *
 *   node bench/eval-graph.mjs [--fixture nestjs] [--scope packages/core,packages/common] [--kinds property,field] [--typescript DIR]
 */
import * as typescript from './judges/typescript.mjs';
import { grade, finish, opt } from './grade.mjs';

finish(await grade(typescript, { fixture: 'nestjs', scope: 'packages/core,packages/common', kinds: 'function,method,class,interface', options: { typescript: opt('--typescript') } }));

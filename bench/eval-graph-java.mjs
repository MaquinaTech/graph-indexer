#!/usr/bin/env node
/**
 * Reference accuracy for Java against javac (bench/judges/java.mjs); options and rows in bench/grade.mjs.
 *
 *   node bench/eval-graph-java.mjs --fixture jsoup --fixture-dir ~/.gi-agentic/java [--src src/main/java] [--n 200]
 */
import * as java from './judges/java.mjs';
import { grade, finish, opt } from './grade.mjs';

finish(await grade(java, { fixture: 'spring', kinds: 'method,class,interface,enum', options: { src: opt('--src', 'src/main/java').split(',') } }));

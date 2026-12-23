/** Python extraction spec. See ../extract.mjs for the capture convention. */

// PEP 604 unions in annotations (`A | B.C | None`) nest left to right: one pattern per depth
const UNION_TYPES = [1, 2, 3, 4].flatMap(d => [
    `(type ${'(binary_operator '.repeat(d)}(identifier) @name${')'.repeat(d)}) @ref.type`,
    `(type ${'(binary_operator '.repeat(d)}(attribute object: (_) @recv attribute: (identifier) @name)${')'.repeat(d)}) @ref.type`,
]).join('\n');

/** The assignments that give a value to `target`: `a = 1`, `a, b = 1, 2`, `a = b = 1`. */
const TARGETS = (target) => `[(assignment left: ${target}) (assignment left: [(pattern_list [${target} (list_splat_pattern ${target})]) (tuple_pattern [${target} (list_splat_pattern ${target})]) (list_pattern [${target} (list_splat_pattern ${target})])])
  (assignment right: (assignment left: ${target})) (assignment right: (assignment right: (assignment left: ${target})))]`;

const QUERY = `
(function_definition name: (identifier) @name return_type: (type) @type) @def.function
(function_definition name: (identifier) @name) @def.function
(class_definition name: (identifier) @name) @def.class
(expression_statement ${TARGETS('(identifier) @name')}) @def.variable
(module (type_alias_statement left: (type [(identifier) @name (generic_type . (identifier) @name)])) @def.variable)
(class_definition body: (block (expression_statement (assignment left: (identifier) @name type: (type) @type)) @def.field))
(class_definition body: (block (expression_statement ${TARGETS('(identifier) @name')}) @def.field))
(class_definition body: (block (if_statement [consequence: (block (expression_statement ${TARGETS('(identifier) @name')}) @def.field) alternative: (_ (block (expression_statement ${TARGETS('(identifier) @name')}) @def.field))])))
(expression_statement ${TARGETS('(attribute object: (identifier) @_self attribute: (identifier) @name)')} @def.field (#eq? @_self "self"))

(call function: (identifier) @name) @ref.call
(call function: (attribute object: (_) @recv attribute: (identifier) @name)) @ref.call
(class_definition superclasses: (argument_list (identifier) @name)) @ref.inherit
(class_definition superclasses: (argument_list (attribute object: (_) @recv attribute: (identifier) @name))) @ref.inherit
(class_definition superclasses: (argument_list (subscript value: (attribute object: (_) @recv attribute: (identifier) @name)))) @ref.inherit
(decorator (identifier) @name) @ref.decorator
(decorator (attribute object: (_) @recv attribute: (identifier) @name)) @ref.decorator
(decorator (call function: (identifier) @name)) @ref.decorator
(decorator (attribute object: (identifier) @name attribute: (identifier) @_acc (#match? @_acc "^(setter|getter|deleter)$"))) @ref.accessor
(decorator (call function: (attribute object: (_) @recv attribute: (identifier) @name))) @ref.decorator
(type (identifier) @name) @ref.type
(type (attribute object: (_) @recv attribute: (identifier) @name)) @ref.type
(type (generic_type (identifier) @name)) @ref.type
(type (generic_type (type_parameter (type (identifier) @name)))) @ref.type
(type (string (string_content) @name)) @ref.type
${UNION_TYPES}
(call function: [(identifier) (attribute)] @_tv arguments: (argument_list (keyword_argument name: (identifier) @_bound value: (string (string_content) @name))) (#match? @_tv "TypeVar$") (#eq? @_bound "bound")) @ref.type
(expression_statement (assignment left: (identifier) @_all right: [(list (string (string_content) @name)) (tuple (string (string_content) @name))] (#eq? @_all "__all__"))) @ref.value
(attribute object: (identifier) @name) @ref.value
(argument_list (identifier) @name) @ref.value
(keyword_argument value: (identifier) @name) @ref.value
(call function: [(identifier) (attribute)] @recv arguments: (argument_list (keyword_argument name: (identifier) @name))) @ref.keyword
(list (identifier) @name) @ref.value
(tuple (identifier) @name) @ref.value
(set (identifier) @name) @ref.value
(pair value: (identifier) @name) @ref.value
(assignment right: (identifier) @name) @ref.value
(return_statement (identifier) @name) @ref.value
(pair key: (identifier) @name) @ref.value
(subscript value: (identifier) @_generic subscript: (identifier) @name (#match? @_generic "^[A-Z]")) @ref.type
(subscript value: (identifier) @_generic subscript: (attribute object: (_) @recv attribute: (identifier) @name) (#match? @_generic "^[A-Z]")) @ref.type
(subscript value: (attribute) subscript: (identifier) @name (#match? @name "^[A-Z]")) @ref.type
(subscript value: (attribute) subscript: (attribute object: (_) @recv attribute: (identifier) @name) (#match? @name "^[A-Z]")) @ref.type
(subscript value: [(identifier) (attribute)] subscript: (list (identifier) @name) (#match? @name "^[A-Z]")) @ref.type
(subscript value: [(identifier) (attribute)] subscript: (string (string_content) @name) (#match? @name "^[A-Z][A-Za-z0-9_]*$")) @ref.type
(except_clause value: (identifier) @name) @ref.type
(except_clause value: (attribute object: (_) @recv attribute: (identifier) @name)) @ref.type
(except_clause value: (tuple (identifier) @name)) @ref.type
(except_clause value: (tuple (attribute object: (_) @recv attribute: (identifier) @name))) @ref.type
(except_clause value: (as_pattern (identifier) @name)) @ref.type
(except_clause value: (as_pattern (attribute object: (_) @recv attribute: (identifier) @name))) @ref.type
(except_clause value: (as_pattern (tuple (identifier) @name))) @ref.type
(except_clause value: (as_pattern (tuple (attribute object: (_) @recv attribute: (identifier) @name)))) @ref.type
(return_statement (expression_list (identifier) @name)) @ref.value
(attribute object: (_) @recv attribute: (identifier) @name) @ref.read

[(lambda) (list_comprehension) (set_comprehension) (dictionary_comprehension) (generator_expression)] @scope
(return_statement (_) @ret)
(import_statement) @import
(import_from_statement) @import

(assignment left: (identifier) @bind.name right: (_) @bind.expr) @bind
(assignment left: (identifier) @bind.name type: (type) @bind.type) @bind
(assignment left: [(pattern_list) (tuple_pattern)] @bind.tuple right: (_) @bind.expr) @bind
(typed_parameter (identifier) @bind.name type: (type) @bind.type) @bind
(parameters (identifier) @bind.name @bind.local) @bind
(default_parameter name: (identifier) @bind.name @bind.local) @bind
(parameters (list_splat_pattern (identifier) @bind.name @bind.local)) @bind
(parameters (dictionary_splat_pattern (identifier) @bind.name @bind.local)) @bind
(lambda_parameters (identifier) @bind.name @bind.local) @bind
(typed_default_parameter name: (identifier) @bind.name type: (type) @bind.type) @bind
(for_statement left: (identifier) @bind.name right: (_) @bind.elem) @bind
(for_in_clause left: (identifier) @bind.name right: (_) @bind.elem) @bind
(for_statement left: [(pattern_list) (tuple_pattern)] @unpack.names right: (_) @unpack.each) @unpack
(for_in_clause left: [(pattern_list) (tuple_pattern)] @unpack.names right: (_) @unpack.each) @unpack
(named_expression name: (identifier) @bind.name value: (_) @bind.expr) @bind
(call function: (identifier) @_f arguments: (argument_list . (_) @bind.each (keyword_argument name: (identifier) @_k value: (lambda parameters: (lambda_parameters . (identifier) @bind.param .)))) (#match? @_f "^(sorted|min|max)$") (#eq? @_k "key")) @bind
(call function: (attribute object: (_) @bind.each attribute: (identifier) @_m) arguments: (argument_list (keyword_argument name: (identifier) @_k value: (lambda parameters: (lambda_parameters . (identifier) @bind.param .)))) (#eq? @_m "sort") (#eq? @_k "key")) @bind
(call function: (identifier) @_f arguments: (argument_list . (lambda parameters: (lambda_parameters . (identifier) @bind.param .)) . (_) @bind.each) (#match? @_f "^(map|filter)$")) @bind
(pattern_list (identifier) @local)
(tuple_pattern (identifier) @local)
(list_pattern (identifier) @local)
(list_splat_pattern (identifier) @local)
(as_pattern_target (identifier) @local)
(except_clause value: (as_pattern [(identifier) (attribute)] @bind.type alias: (as_pattern_target (identifier) @bind.name))) @bind
(case_pattern (dotted_name . (identifier) @local .))
(global_statement (identifier) @global)
(with_item value: (as_pattern (_) @bind.expr alias: (as_pattern_target (identifier) @bind.name))) @bind
(assignment left: (attribute object: (identifier) @_self attribute: (identifier) @field.name) right: (_) @field.expr (#eq? @_self "self")) @field
(assignment left: (attribute object: (identifier) @_self attribute: (identifier) @field.name) type: (type) @field.type (#eq? @_self "self")) @field
(class_definition body: (block (expression_statement (assignment left: (identifier) @field.name type: (type) @field.type)) @field))
`;

const BUILTIN_CALLS = new Set([
    'print', 'len', 'range', 'isinstance', 'issubclass', 'hasattr', 'getattr', 'setattr', 'delattr', 'super',
    'str', 'int', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'frozenset', 'bytes', 'bytearray', 'type',
    'object', 'enumerate', 'zip', 'map', 'filter', 'sorted', 'reversed', 'min', 'max', 'sum', 'any', 'all',
    'abs', 'round', 'repr', 'hash', 'id', 'iter', 'next', 'open', 'callable', 'vars', 'dir', 'format',
    'staticmethod', 'classmethod', 'property', 'NotImplementedError', 'ValueError', 'TypeError', 'KeyError',
    'RuntimeError', 'Exception', 'AttributeError', 'IndexError', 'StopIteration', 'AssertionError', 'OSError',
    'IOError', 'ImportError', 'NameError', 'ZeroDivisionError', 'PermissionError', 'FileNotFoundError',
]);
// the modules that come with Python
export const PYTHON_STDLIB = new Set(`abc aifc argparse array ast asyncio atexit audioop base64 bdb binascii bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall
    concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno faulthandler
    fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http imaplib imghdr importlib inspect io
    ipaddress itertools json keyword linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder multiprocessing netrc nis nntplib ntpath nturl2path numbers opcode
    operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data
    pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib sndhdr socket socketserver spwd sqlite3
    sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap threading
    time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser wsgiref xdrlib xml
    xmlrpc zipapp zipfile zipimport zlib zoneinfo`.split(/\s+/));
// (and, by the names files give them, the libraries that are everywhere: those of LIBRARIES)
const EXTERNAL_RECEIVERS = new Set(['os', 'sys', 're', 'json', 'math', 'time', 'datetime', 'logging', 'logger',
    'log', 'typing', 'collections', 'itertools', 'functools', 'asyncio', 'subprocess', 'shutil', 'pathlib', 'random',
    'np', 'pd', 'torch', 'tf', 'pytest', 'unittest', 'mock', 'warnings', 'inspect', 'copy', 'pickle', 'uuid', 'base64',
    'hashlib', 'threading', 'contextlib', 'dataclasses', 'enum', 'abc', 'io', 'tempfile', 'glob', 'string', 'decimal']);
const LIBRARIES = new Set(['numpy', 'pandas', 'torch', 'tensorflow', 'pytest', 'mock', 'structlog', 'loguru']);
const PRIMITIVES = new Set(['str', 'int', 'float', 'bool', 'bytes', 'None', 'Any', 'object', 'list', 'dict', 'set',
    'tuple', 'List', 'Dict', 'Set', 'Tuple', 'Optional', 'Union', 'Callable', 'Iterable', 'Iterator', 'Sequence',
    'Mapping', 'Type', 'Generator', 'AsyncGenerator', 'Awaitable', 'Coroutine', 'Literal', 'ClassVar', 'Self']);

function stripDocString(t) {
    return t.replace(/^[rRbBuUfF]*("""|'''|"|')/, '').replace(/("""|'''|"|')$/, '')
        .split('\n').map(l => l.trim()).filter(Boolean).join(' ');
}

function docOf(defNode) {
    const body = defNode.childForFieldName('body');
    const first = body?.namedChild(0);
    if (first?.type === 'expression_statement') {
        const s = first.namedChild(0);
        if (s?.type === 'string') return stripDocString(s.text);
    }
    return null; // fall back to comments above
}

function dotted(node) { return node ? node.text.replace(/\s+/g, '') : null; }

function parseImport(node) {
    const out = [];
    if (node.type === 'import_statement') {
        for (const c of node.namedChildren) {
            if (c.type === 'dotted_name') {
                const mod = dotted(c);
                out.push({ source: mod, imported: '*', local: mod });
                // `import a.b` also binds `a`, to the package a
                const top = mod.split('.')[0];
                if (top !== mod && !out.some(o => o.local === top)) out.push({ source: top, imported: '*', local: top });
            } else if (c.type === 'aliased_import') {
                const mod = dotted(c.childForFieldName('name'));
                out.push({ source: mod, imported: '*', local: c.childForFieldName('alias')?.text || mod });
            }
        }
    } else if (node.type === 'import_from_statement') {
        const modNode = node.childForFieldName('module_name');
        const source = dotted(modNode) || '.';
        let any = false;
        for (const c of node.namedChildren) {
            if (c === modNode || c.id === modNode?.id) continue;
            if (c.type === 'dotted_name') { const n = dotted(c); out.push({ source, imported: n, local: n.split('.').pop() }); any = true; }
            else if (c.type === 'aliased_import') {
                const n = dotted(c.childForFieldName('name'));
                out.push({ source, imported: n, local: c.childForFieldName('alias')?.text || n }); any = true;
            } else if (c.type === 'wildcard_import') { out.push({ source, imported: '*', local: null, wildcard: true }); any = true; }
        }
        if (!any) out.push({ source, imported: null, local: null });
    }
    return out;
}

// where an identifier names something without using it (the node around it → its field there, or true for any)
const NAMING = {
    dotted_name: true, aliased_import: true, import_statement: true, import_from_statement: true, global_statement: true, nonlocal_statement: true, type_parameter: true,
    parameters: true, lambda_parameters: true, typed_parameter: true, default_parameter: 'name', typed_default_parameter: 'name', keyword_argument: 'name',
    list_splat_pattern: true, dictionary_splat_pattern: true, pattern_list: true, tuple_pattern: true, list_pattern: true, as_pattern_target: true,
    assignment: 'left', for_statement: 'left', for_in_clause: 'left', named_expression: 'name', attribute: 'attribute', function_definition: 'name', class_definition: 'name',
};

// the names a type is written with around others (`Union[A, B]`, `list[A]`)
const TYPE_FORMS = new Set(['Union', 'Optional', 'Annotated', 'Type', 'type', 'List', 'list', 'Dict', 'dict', 'Set', 'set', 'FrozenSet', 'frozenset', 'Tuple', 'tuple', 'Deque', 'deque', 'DefaultDict', 'defaultdict',
    'Sequence', 'MutableSequence', 'Iterable', 'Iterator', 'Collection', 'Mapping', 'MutableMapping', 'Awaitable', 'Callable']);
const TYPE_NAME = /^(?:\w+\.)*_*[A-Z]\w*[a-z]\w*$/;
/** What a module's name stands for where it names a type (`Pair = Union[A, B]`, `Items = list[Item]`, `Old = New`, `type Pair = A | B`), as written; null for any other value. */
function typeAlias(node) {
    if (node.type === 'type_alias_statement') return node.childForFieldName('right')?.text ?? null;
    const a = node.type === 'assignment' ? node : node.namedChildren[0];
    const right = a?.type === 'assignment' ? a.childForFieldName('right') : null, type = right && a.childForFieldName('type');
    if (!right || type) return /(?:^|\.)TypeAlias$/.test(type?.text ?? '') ? right.text : null;
    const isType = (n, inner) => n.type === 'identifier' || n.type === 'attribute' ? TYPE_NAME.test(n.text) || (inner && /^(?:str|int|float|bool|bytes|None)$/.test(n.text)) : n.type === 'none' || n.type === 'string' ? inner
        : n.type === 'subscript' ? TYPE_FORMS.has(n.childForFieldName('value')?.text.split('.').pop())
            : n.type === 'binary_operator' && n.childForFieldName('operator')?.text === '|' && isType(n.childForFieldName('left'), true) && isType(n.childForFieldName('right'), true);
    return TYPE_NAME.test(a.childForFieldName('left').text) && isType(right, false) ? right.text : null;
}

const argumentsOf = (call) => (call.childForFieldName('arguments')?.namedChildren ?? []).filter(c => c.type !== 'comment' && c.type !== 'keyword_argument');
/** `f(…)` or `module.f(…)`: f's name; null for any other node. */
function calledName(node) {
    const fn = node.type === 'call' ? node.childForFieldName('function') : null;
    return fn?.type === 'identifier' ? fn.text : fn?.type === 'attribute' && fn.childForFieldName('object')?.type === 'identifier' ? fn.childForFieldName('attribute').text : null;
}

const COPIES = new Set(['list', 'tuple', 'set', 'frozenset', 'sorted', 'reversed', 'iter', 'deque']);
/** The collection whose elements `node` holds (`sorted(xs)`, `[x for x in xs if x.ok]`), in the words of `describe`. */
function collectionSource(node, describe) {
    if (node.type === 'call' && node.childForFieldName('function')?.type === 'identifier') {
        const name = calledName(node), args = COPIES.has(name) || name === 'filter' ? argumentsOf(node) : [];
        const of = args[name === 'filter' ? 1 : 0];
        return of && args.length === (name === 'filter' ? 2 : 1) ? describe(of) : null;
    }
    if (!/_comprehension$|^generator_expression$/.test(node.type)) return null;
    const body = node.childForFieldName('body'), loops = node.namedChildren.filter(c => c.type === 'for_in_clause');
    return body?.type === 'identifier' && loops.length === 1 && loops[0].childForFieldName('left')?.text === body.text ? describe(loops[0].childForFieldName('right')) : null;
}

const oneOfEach = (d) => (d && /^[\w.()[\]]+$/.test(d) ? d : null);
/** What each name of a loop's pattern is: `for i, x in enumerate(xs)`, `for k, v in d.items()`, `for a, b in zip(xs, ys)`, `for a, b in pairs`. */
function unpackEach(pattern, each, describe) {
    const names = pattern.namedChildren, call = calledName(each), args = call ? argumentsOf(each) : [], out = [];
    const element = (n, of) => {
        if (n?.type === 'identifier') out.push({ name: n.text, each: describe(of) });
        else if (n && /^(?:tuple|list)_pattern$|^pattern_list$/.test(n.type)) out.push(...unpackEach(n, of, describe));
    };
    const items = each.type === 'call' && each.childForFieldName('function')?.type === 'attribute' && each.childForFieldName('function').childForFieldName('attribute').text === 'items' && !argumentsOf(each).length;
    if (items && names.length === 2) element(names[1], each.childForFieldName('function').childForFieldName('object'));
    else if (call === 'enumerate' && names.length === 2 && args.length) element(names[1], args[0]);
    else if (call === 'zip' && names.length === args.length) names.forEach((n, i) => element(n, args[i]));
    else { const d = oneOfEach(describe(each)); if (d) names.forEach((n, i) => { if (n.type === 'identifier') out.push({ name: n.text, expr: `${d}[].${i}` }); }); }
    return out;
}

/** Values the library's own functions hand back as they were given: an element (`next(xs)`, `max(xs, key=f)`) or a copy of it. */
function givenBack(node, describe) {
    const name = calledName(node), args = name ? argumentsOf(node) : [];
    if (name === 'next' && args.length || (name === 'max' || name === 'min') && args.length === 1) { const d = oneOfEach(describe(args[0])); return d ? d + '[]' : undefined; }
    return (name === 'copy' || name === 'deepcopy' || name === 'replace') && args.length === 1 && args[0].type !== 'string' ? describe(args[0]) : undefined;
}

export const python = {
    id: 'python',
    // `self.x = …` inside a method declares an instance attribute of the class (first assignment wins)
    hoistMemberFields: true,
    classValues: true,
    // a bare name bound in the function (parameter, assignment, loop variable) is that local
    localNames: true,
    flowTypes: true,  // …of the type of the assignment that holds where it is read
    classScope: true, // what a class body assigns is in scope in the rest of it
    // `self.__class__(…)` makes one of the same class; what `with x as v` and `x(…)` give is what these return, where the class has them
    onlyOutside: { variable: ['function_definition', 'class_definition'] }, // what a module binds, in whatever block of it; a function's names are its own and a class's its fields
    identityMethods: new Set(['__class__', '__enter__', '__aenter__', '__call__']),
    enteredBy: (node) => (node.type !== 'with_item' ? null : node.parent?.parent?.child(0)?.type === 'async' ? '__aenter__' : '__enter__'),
    calledBy: '__call__',
    grammar: 'python',
    // Python 3.15's lazy imports (PEP 810): `lazy` is a soft keyword before `import`/`from` at the
    // start of a statement, which tree-sitter-python 0.25 does not know; blanked, the import
    // statement is read as written (same length, so positions are unchanged)
    rewriteSource: (src) => (src.includes('lazy') ? src.replace(/^([ \t]*)lazy(?=[ \t]+(?:import|from)[ \t])/gm, '$1    ') : src),
    extensions: ['.py', '.pyi'],
    family: 'python',
    query: QUERY,
    implicitThis: false,
    // `x.m()` on an object of unknown type does not bind to the one class that declares an `m`
    noNameGuess: true,
    paramReceivers: true,
    typeAlias,
    selfNames: ['self', 'cls'],
    externalReceivers: EXTERNAL_RECEIVERS,
    wellKnown: (name, from) => from == null || PYTHON_STDLIB.has(from.split('.')[0]) || LIBRARIES.has(from.split('.')[0]),
    builtinCalls: BUILTIN_CALLS,
    testFile: /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*\.py$|_test\.py$|(^|\/)conftest\.py$/,
    commentTypes: ['comment'],
    docWrappers: new Set(['decorated_definition']),
    docOf,
    parseImport,
    names: (around, field) => NAMING[around] === true || (field && NAMING[around] === field),
    isExported: (node, name) => !name.startsWith('_') || /^__\w+__$/.test(name),
    visibility: (node, name) => (name && name.startsWith('_') && !/^__\w+__$/.test(name) ? 'private' : null),
    isPrimitiveType: (t) => PRIMITIVES.has(t),
    localRange: () => true, // (a name a function binds is its own in all of it)
    castType: (node) => (calledName(node) === 'cast' && argumentsOf(node).length === 2 ? argumentsOf(node)[0].text : null),
    collectionSource,
    receiverDescriptor: givenBack,
    sliceOf: (node) => (node.type === 'subscript' && node.childForFieldName('subscript')?.type === 'slice' ? node.childForFieldName('value') : null),
    unpackEach,
    unionTypes: /^\d/, // `A | B`, `Union[A, B]`: one of them
    typePaths: true,   // `httpx.Client`: the module says which Client
    valueOperators: { or: ['left', 'right'], and: ['right'] },
    sameElements: new Set(['copy', 'values']),
    isStatic: (node) => node.parent?.type === 'decorated_definition' && node.parent.namedChildren.some(c => c.type === 'decorator' && /^@(staticmethod|classmethod)\b/.test(c.text)),
    transparentTypes: new Set(['Optional', 'Final', 'ClassVar', 'Annotated', 'Type', 'type', 'Awaitable', 'Required', 'NotRequired', 'ReadOnly']),
    elementTypes: new Set(['list', 'List', 'Sequence', 'MutableSequence', 'Iterable', 'Iterator', 'AsyncIterable', 'AsyncIterator',
        'Generator', 'AsyncGenerator', 'set', 'Set', 'frozenset', 'FrozenSet', 'AbstractSet', 'MutableSet', 'Collection', 'Deque', 'deque', 'tuple', 'Tuple']),
    positionalTuples: new Set(['tuple', 'Tuple']),
    elementMethods: new Set(['pop', 'popleft']),
    mapTypes: new Set(['dict', 'Dict', 'Mapping', 'MutableMapping', 'DefaultDict', 'defaultdict', 'OrderedDict']),
    mapMethods: new Set(['get', 'pop', 'setdefault']),
    mapValueMethods: new Set(['values']),
    decoratorsOf(node) {
        const p = node.parent;
        if (p?.type !== 'decorated_definition') return [];
        return p.namedChildren.filter(c => c.type === 'decorator').map(d => d.text.replace(/^@/, '').split('(')[0].trim()).slice(0, 8);
    },
    bodyField: 'body',
    signatureCleanup: (text) => text.replace(/:$/, ''),
};

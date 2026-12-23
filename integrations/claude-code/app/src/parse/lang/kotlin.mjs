/** Kotlin extraction spec (fwcd/tree-sitter-kotlin; the grammar has no field names, so patterns are positional). */

const QUERY = `
[(lambda_literal) (anonymous_function)] @scope
(class_declaration (type_identifier) @name) @def.class
(object_declaration (type_identifier) @name) @def.object
(function_declaration (simple_identifier) @name (user_type) @type) @def.function
(function_declaration (simple_identifier) @name) @def.function
(class_body (property_declaration (variable_declaration (simple_identifier) @name (user_type) @type)) @def.property)
(class_body (property_declaration (variable_declaration (simple_identifier) @name)) @def.property)
(source_file (property_declaration (variable_declaration (simple_identifier) @name)) @def.variable)
(class_parameter (binding_pattern_kind) (simple_identifier) @name (user_type) @type) @def.property
(class_parameter (binding_pattern_kind) (simple_identifier) @name) @def.property
(type_alias (type_identifier) @name) @def.type
(enum_entry (simple_identifier) @name) @def.constant

(call_expression . (simple_identifier) @name) @ref.call
(call_expression . (navigation_expression (_) @recv . (navigation_suffix (simple_identifier) @name))) @ref.call
(delegation_specifier (constructor_invocation (user_type (type_identifier) @name))) @ref.inherit
(delegation_specifier (user_type (type_identifier) @name)) @ref.inherit
(user_type (type_identifier) @name) @ref.type
(annotation (user_type (type_identifier) @name)) @ref.decorator
(annotation (constructor_invocation (user_type (type_identifier) @name))) @ref.decorator
(value_argument . (simple_identifier) @name .) @ref.value
(value_argument (simple_identifier) "=" (simple_identifier) @name) @ref.value
(callable_reference . "::" (simple_identifier) @name) @ref.value
(callable_reference (type_identifier) @recv (simple_identifier) @name) @ref.read

(import_header) @import

(property_declaration (variable_declaration (simple_identifier) @bind.name (user_type) @bind.type)) @bind
(property_declaration (variable_declaration (simple_identifier) @bind.name) (call_expression . (simple_identifier) @bind.call)) @bind
(parameter (simple_identifier) @bind.name (user_type) @bind.type) @bind
(parameter (simple_identifier) @local)
(statements (property_declaration (variable_declaration (simple_identifier) @local)))
(lambda_parameters (variable_declaration (simple_identifier) @local))
(for_statement (variable_declaration (simple_identifier) @local))
(class_parameter (simple_identifier) @field.name (user_type) @field.type) @field
(class_body (property_declaration (variable_declaration (simple_identifier) @field.name (user_type) @field.type)) @field)
(class_body (property_declaration (variable_declaration (simple_identifier) @field.name) (call_expression . (simple_identifier) @field.call)) @field)
`;

const PRIMITIVES = new Set(['String', 'Int', 'Long', 'Double', 'Float', 'Boolean', 'Char', 'Byte', 'Short', 'Unit',
    'Any', 'Nothing', 'List', 'MutableList', 'Map', 'MutableMap', 'Set', 'MutableSet', 'Array', 'Pair', 'Triple',
    'Flow', 'StateFlow', 'MutableStateFlow', 'LiveData', 'MutableLiveData', 'Sequence']);

const LIBRARIES = /^(android|timber|java|kotlin)\b/;
function parseImport(node) {
    const text = node.text.split('\n')[0].replace(/^import\s+/, '').replace(/;\s*$/, '').trim();
    const alias = /\s+as\s+(\w+)$/.exec(text);
    const path = text.replace(/\s+as\s+\w+$/, '').trim();
    if (path.endsWith('.*')) return [{ source: path.slice(0, -2), imported: '*', local: null, wildcard: true }];
    const parts = path.split('.');
    const name = parts.pop();
    return [{ source: parts.join('.'), imported: name, local: alias ? alias[1] : name }];
}

/** Where a name holds: the whole function or lambda (a parameter), the loop, or the rest of the block (`val x = …`). */
function localRange(node) {
    const p = node.parent;
    if (p?.type === 'parameter') return true;
    let b = p;
    while (b && !['statements', 'lambda_literal', 'for_statement'].includes(b.type)) b = b.parent;
    return !b || b.type === 'lambda_literal' ? true : [node.startIndex, b.endIndex];
}

function modifiers(node) { return node.namedChildren.find(c => c.type === 'modifiers')?.text ?? ''; }

function fileInfo(root) {
    const pkg = root.namedChildren.find(c => c.type === 'package_header');
    return { package: pkg ? pkg.text.replace(/^package\s+/, '').trim() : null };
}

export const kotlin = {
    id: 'kotlin',
    grammar: 'kotlin',
    extensions: ['.kt', '.kts'],
    enumMethods: new Map([['valueOf', 'one'], ['values', 'all'], ['entries', 'all']]),
    family: 'jvm',
    query: QUERY,
    implicitThis: true,
    localArgs: true, // an argument named like a parameter or a local is that
    localRange,
    selfNames: ['this'],
    externalReceivers: new Set(['Log', 'Timber', 'System', 'Math', 'println']),
    wellKnown: (name, from, { imports }) => (from != null ? LIBRARIES.test(from)
        : !/^(Log|Timber)$/.test(name) || imports.some(i => i.wildcard && LIBRARIES.test(i.source))),
    builtinCalls: new Set(['println', 'print', 'listOf', 'mutableListOf', 'mapOf', 'mutableMapOf', 'setOf', 'mutableSetOf',
        'arrayOf', 'emptyList', 'emptyMap', 'emptySet', 'require', 'requireNotNull', 'check', 'checkNotNull', 'error',
        'lazy', 'let', 'also', 'apply', 'run', 'with', 'repeat', 'TODO', 'assert', 'assertEquals', 'assertTrue', 'launch',
        'async', 'runBlocking', 'withContext', 'remember', 'mutableStateOf']),
    testFile: /(^|\/)src\/(test|androidTest)\/|Test\.kt$/,
    commentTypes: ['comment', 'multiline_comment', 'line_comment'],
    parseImport,
    isExported: (node) => !/\b(private|internal)\b/.test(modifiers(node)),
    visibility: (node) => { const m = modifiers(node); return /\bprivate\b/.test(m) ? 'private' : /\bprotected\b/.test(m) ? 'protected' : null; },
    isPrimitiveType: (t) => PRIMITIVES.has(t),
    elementTypes: new Set(['List', 'MutableList', 'ArrayList', 'Set', 'MutableSet', 'HashSet', 'LinkedHashSet', 'Collection', 'MutableCollection', 'Iterable', 'Sequence', 'Array']),
    elementMethods: new Set(['get', 'first', 'last', 'firstOrNull', 'lastOrNull', 'single', 'singleOrNull', 'elementAt', 'getOrNull', 'find', 'random', 'removeFirst', 'removeLast']),
    mapTypes: new Set(['Map', 'MutableMap', 'HashMap', 'LinkedHashMap']),
    mapMethods: new Set(['get', 'getValue', 'getOrDefault', 'getOrElse', 'getOrPut', 'remove']),
    mapValueMethods: new Set(['values']),
    refineKind(kind, d) {
        if (d.node.type === 'class_declaration') {
            const head = d.node.text.slice(0, d.node.text.indexOf(d.nameNode.text));
            if (/\binterface\b/.test(head)) return 'interface';
            if (/\benum\b/.test(head)) return 'enum';
        }
        return kind;
    },
    decoratorsOf(node) {
        const m = node.namedChildren.find(c => c.type === 'modifiers');
        return m ? m.namedChildren.filter(c => c.type === 'annotation').map(a => a.text.replace(/^@/, '').split('(')[0]).slice(0, 8) : [];
    },
    fileInfo,
    // the type an extension function is declared for
    extensionOf: (sig, name) => new RegExp(`\\bfun\\s+(?:<[^(]*?>\\s*)?([A-Za-z_][\\w.]*)(?:<[^(]*>)?\\??\\.${name}\\s*\\(`).exec(sig)?.[1].split('.').pop() ?? null,
    nestedTypes: true,
    typePaths: true,
    // (`java.util.Date`: one node, its parts side by side)
    typeQualifier: (name) => (name.parent?.type === 'user_type' ? name.parent.text.slice(0, name.startIndex - name.parent.startIndex).replace(/\s+/g, '').replace(/\.$/, '') || null : null),
    bodyField: null,
    signatureCleanup: (text) => text.replace(/\s*[{=].*$/s, ''),
};

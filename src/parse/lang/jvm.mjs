import { simpleParamType } from '../arity.mjs';
/** Java extraction spec (Kotlin/Scala live in their own modules). */

const T = (cap) => `[(type_identifier) @${cap} (generic_type (type_identifier) @${cap}) (scoped_type_identifier (type_identifier) @${cap} .) (generic_type (scoped_type_identifier (type_identifier) @${cap} .))]`;
// …as a reference: `Outer.Inner` keeps what it is qualified by (`implements Connection.Request` inside a class that nests a Request of its own)
const TQ = `[(type_identifier) @name (generic_type (type_identifier) @name) (scoped_type_identifier . (_) @recv (type_identifier) @name .) (generic_type (scoped_type_identifier . (_) @recv (type_identifier) @name .))]`;

const JAVA_QUERY = `
(class_declaration name: (identifier) @name) @def.class
(class_declaration name: (identifier) @name superclass: (superclass (_) @type)) @def.class
(interface_declaration name: (identifier) @name) @def.interface
(enum_declaration name: (identifier) @name) @def.enum
(record_declaration name: (identifier) @name) @def.class
(annotation_type_declaration name: (identifier) @name) @def.interface
(method_declaration type: (_) @type name: (identifier) @name) @def.method
(method_declaration name: (identifier) @name) @def.method
(constructor_declaration name: (identifier) @name) @def.constructor
(compact_constructor_declaration name: (identifier) @name) @def.constructor
(annotation_type_element_declaration type: (_) @type name: (identifier) @name) @def.method
(record_declaration parameters: (formal_parameters (formal_parameter type: (_) @type name: (identifier) @name) @def.property))
(constant_declaration type: (_) @type declarator: (variable_declarator name: (identifier) @name)) @def.field
(field_declaration type: (_) @type declarator: (variable_declarator name: (identifier) @name)) @def.field
(field_declaration declarator: (variable_declarator name: (identifier) @name)) @def.field
(enum_constant name: (identifier) @name body: (class_body)) @def.class
(enum_constant name: (identifier) @name) @def.constant
(object_creation_expression "new" @name (class_body)) @def.class

(method_invocation !object name: (identifier) @name) @ref.call
(method_invocation object: (_) @recv name: (identifier) @name) @ref.call
(object_creation_expression type: ${TQ}) @ref.new
(superclass ${TQ}) @ref.inherit
(super_interfaces (type_list ${TQ})) @ref.inherit
(object_creation_expression type: ${TQ} (class_body)) @ref.inherit
(extends_interfaces (type_list ${TQ})) @ref.inherit
(scoped_type_identifier . (_) @recv (type_identifier) @name .) @ref.type
(type_identifier) @name @ref.type
(marker_annotation name: (identifier) @name) @ref.decorator
(annotation name: (identifier) @name) @ref.decorator
(method_reference . (_) @recv (identifier) @name) @ref.call
(annotation name: (identifier) @recv arguments: (annotation_argument_list (element_value_pair key: (identifier) @name))) @ref.call
; a class named on the left of a static access: StringUtil.join(…), Token.TokenType.EOF, Foo::bar
; (a constant in capitals is not a class; a name that is no type of the repository resolves to nothing)
(method_invocation object: ((identifier) @name @ref.type (#match? @name "^[A-Z]\\w*[a-z]")))
(field_access object: ((identifier) @name @ref.type (#match? @name "^[A-Z]\\w*[a-z]")))
(method_reference . ((identifier) @name @ref.type (#match? @name "^[A-Z]\\w*[a-z]")))
; a nested class named through its outer one: Token.TokenType.EOF, Document.QuirksMode.quirks
(field_access object: (field_access object: (identifier) @recv field: (identifier) @name (#match? @name "^[A-Z]\\w*[a-z]")) @ref.type)
(method_invocation object: (field_access object: (identifier) @recv field: (identifier) @name (#match? @name "^[A-Z]\\w*[a-z]")) @ref.type)
(argument_list (identifier) @name) @ref.value
(field_access object: (_) @recv field: (identifier) @name) @ref.read
(switch_expression condition: (parenthesized_expression (_) @recv) body: (switch_block [(switch_block_statement_group (switch_label (identifier) @name)) (switch_rule (switch_label (identifier) @name))])) @ref.label
(record_pattern (identifier) @name) @ref.type

(method_invocation arguments: (argument_list (lambda_expression) @cb.arg)) @cb.fn @cb
(lambda_expression) @scope
[(block) (constructor_body) (for_statement) (enhanced_for_statement) (while_statement) (if_statement) (try_with_resources_statement) (catch_clause) (switch_rule) (switch_block_statement_group)] @scope.block
(return_statement (_) @ret)
(import_declaration) @import

(local_variable_declaration type: (_) @bind.type declarator: (variable_declarator name: (identifier) @bind.name)) @bind
(local_variable_declaration declarator: (variable_declarator name: (identifier) @bind.name value: (object_creation_expression type: ${T('bind.new')}))) @bind
(local_variable_declaration declarator: (variable_declarator name: (identifier) @bind.name value: (_) @bind.expr)) @bind
(formal_parameter type: (_) @bind.type name: (identifier) @bind.name) @bind
(spread_parameter [(type_identifier) (generic_type) (scoped_type_identifier) (integral_type) (floating_point_type) (boolean_type) (array_type)] @bind.type (variable_declarator name: (identifier) @bind.name)) @bind
(enhanced_for_statement type: (_) @bind.type name: (identifier) @bind.name value: (_) @bind.elem) @bind
(resource type: (_) @bind.type name: (identifier) @bind.name) @bind
(resource name: (identifier) @bind.name value: (_) @bind.expr) @bind
(catch_formal_parameter (catch_type . (_) @bind.type .) name: (identifier) @bind.name) @bind
(instanceof_expression right: (_) @bind.type name: (identifier) @bind.name) @bind
(type_pattern (_) @bind.type . (identifier) @bind.name) @bind
(record_pattern_component (_) @bind.type . (identifier) @bind.name) @bind
[(field_declaration type: (_) @field.type declarator: (variable_declarator name: (identifier) @field.name)) (constant_declaration type: (_) @field.type declarator: (variable_declarator name: (identifier) @field.name))] @field

(formal_parameter name: (identifier) @local)
(spread_parameter (variable_declarator name: (identifier) @local))
(local_variable_declaration declarator: (variable_declarator name: (identifier) @local))
(enhanced_for_statement name: (identifier) @local)
(catch_formal_parameter name: (identifier) @local)
(resource name: (identifier) @local)
(lambda_expression parameters: (identifier) @local)
(inferred_parameters (identifier) @local)
(instanceof_expression name: (identifier) @local)
(type_pattern (identifier) @local)
(record_pattern_component (identifier) @local)
`;

const JAVA_BLOCKS = new Set(['block', 'constructor_body', 'for_statement', 'enhanced_for_statement', 'try_with_resources_statement', 'catch_clause', 'switch_block', 'lambda_expression']);
/** Where the name that `node` declares holds: true for the whole method or lambda (a parameter), else the rest of the block around it. */
function javaLocalRange(node) {
    const p = node.parent?.type === 'variable_declarator' ? node.parent.parent : node.parent;
    if (['formal_parameter', 'spread_parameter', 'lambda_expression', 'inferred_parameters'].includes(p?.type)) return true;
    let b = p;
    while (b && !JAVA_BLOCKS.has(b.type)) b = b.parent;
    return b ? [node.startIndex, b.endIndex] : true;
}

/** `if (!(o instanceof Tag t)) return;`: what a negated test names holds after the statement, not in it. */
function namedByNegation(node) {
    let p = node.type === 'instanceof_expression' ? node : node.parent?.type === 'instanceof_expression' ? node.parent : null;
    while (p && !/_statement$/.test(p.type)) { if (p.type === 'unary_expression') return true; p = p.parent; }
    return false;
}

// where an identifier names something without using it (the node around it → its field there, or true for any)
const JAVA_NAMING = {
    package_declaration: true, import_declaration: true, scoped_identifier: true, marker_annotation: 'name', annotation: 'name', element_value_pair: 'key',
    method_declaration: 'name', constructor_declaration: 'name', compact_constructor_declaration: 'name', annotation_type_element_declaration: 'name', method_invocation: 'name', field_access: 'field',
    labeled_statement: true, break_statement: true, continue_statement: true, record_pattern: true,
};

const JAVA_BUILTIN_TYPES = new Set(['String', 'Object', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Character',
    'Byte', 'Short', 'Void', 'List', 'Map', 'Set', 'Collection', 'Optional', 'Stream', 'Iterable', 'Iterator',
    'ArrayList', 'HashMap', 'HashSet', 'LinkedList', 'Arrays', 'Collections', 'Objects', 'Math', 'System',
    'StringBuilder', 'Exception', 'RuntimeException', 'Throwable', 'Class', 'Thread', 'Override', 'Deprecated',
    'SuppressWarnings', 'FunctionalInterface']);

const JAVA_LIBRARIES = /^(java|javax|jakarta|lombok|org\.(junit|mockito|slf4j|hamcrest|assertj|apache\.(logging|log4j)))\b/;
const JAVA_LANG = new Set(['System', 'Math', 'String', 'Integer', 'Long', 'Double', 'Boolean']);
function javaImport(node) {
    const text = node.text.replace(/^import\s+(static\s+)?/, '').replace(/;\s*$/, '').trim();
    const isStatic = /^import\s+static/.test(node.text);
    if (text.endsWith('.*')) return [{ source: text.slice(0, -2), imported: '*', local: null, wildcard: true, static: isStatic }];
    const parts = text.split('.');
    const name = parts.pop();
    return [{ source: parts.join('.'), imported: name, local: name, static: isStatic }];
}

/** The static type of a call argument where the source says it (literals, typed locals, `new`, casts), else null. */
function javaArgType(n, rawOfLocal) {
    switch (n.type) {
        case 'string_literal': case 'text_block': return 'String';
        case 'character_literal': return 'char';
        case 'decimal_integer_literal': case 'hex_integer_literal': case 'octal_integer_literal': case 'binary_integer_literal': return /[lL]$/.test(n.text) ? 'long' : 'int';
        case 'decimal_floating_point_literal': case 'hex_floating_point_literal': return /[fF]$/.test(n.text) ? 'float' : 'double';
        case 'true': case 'false': return 'boolean';
        case 'null_literal': return '*';
        case 'identifier': return simpleParamType(rawOfLocal(n.text));
        case 'object_creation_expression': return simpleParamType(n.childForFieldName('type')?.text);
        case 'cast_expression': return simpleParamType(n.childForFieldName('type')?.text);
        case 'array_creation_expression': { const t = simpleParamType(n.childForFieldName('type')?.text); return t ? t + '[]'.repeat(Math.max(1, n.namedChildren.filter(c => c.type === 'dimensions_expr' || c.type === 'dimensions').length)) : null; }
        case 'array_access': {
            const arr = n.childForFieldName('array');
            const t = arr?.type === 'identifier' ? simpleParamType(rawOfLocal(arr.text)) : null;
            return t?.endsWith('[]') ? t.slice(0, -2) : null;
        }
        case 'parenthesized_expression': return n.namedChildren[0] ? javaArgType(n.namedChildren[0], rawOfLocal) : null;
        case 'binary_expression': {
            // `"a" + x` is a String
            if (n.childForFieldName('operator')?.text === '+' && [n.childForFieldName('left'), n.childForFieldName('right')].some(c => c?.type === 'string_literal')) return 'String';
            return null;
        }
        default: return null;
    }
}

function modifiersText(node) {
    const m = node.namedChildren.find(c => c.type === 'modifiers');
    return m ? m.text : '';
}

function javaFileInfo(root) {
    const pkg = root.namedChildren.find(c => c.type === 'package_declaration');
    return { package: pkg ? pkg.text.replace(/^package\s+/, '').replace(/;\s*$/, '').trim() : null };
}

/** A type text without the annotations written inside it (`Outer.@Ann(x = @Other("y")) Inner`: `Outer.Inner`). */
function withoutAnnotations(t) {
    let out = '';
    for (let i = 0; i < t.length; i++) {
        if (t[i] !== '@') { out += t[i]; continue; }
        i++;
        while (i < t.length && /[\w.]/.test(t[i])) i++;
        let k = i;
        while (k < t.length && /\s/.test(t[k])) k++;
        if (t[k] === '(') {
            // its arguments, to the parenthesis that closes them (strings and nested annotations inside)
            let depth = 0, quote = null;
            for (; k < t.length; k++) {
                const ch = t[k];
                if (quote) { if (ch === '\\') k++; else if (ch === quote) quote = null; }
                else if (ch === '"' || ch === "'") quote = ch;
                else if (ch === '(') depth++;
                else if (ch === ')' && --depth === 0) break;
            }
            i = k + 1;
        }
        while (i < t.length && /\s/.test(t[i])) i++;
        i--;
    }
    return out.trim();
}

export const java = {
    id: 'java',
    distinctOverloads: true, // each overload is a method of its own: calls bind by argument count
    argType: javaArgType,    // … and, among overloads of one count, by the argument types the source shows
    opaqueCollections: true, // `Deque<Iterator<E>>` is the library's Deque, not a type the index knows
    annotationLines: true, // a bodyless declaration's signature skips the annotation lines above it
    localValues: true, // an argument named like a local or parameter is that variable
    outerNames: true,  // a bare name no method declares is a field: of the class, of what it extends, of the class around it, or imported
    names: (around, field) => JAVA_NAMING[around] === true || (field && JAVA_NAMING[around] === field),
    localRange: javaLocalRange,
    functionScoped: namedByNegation,
// an annotation written inside a type (`Connection.@Nullable Response`, `List<@NonNull String>`) says nothing of what the type is
    // …and an entry of a map holds one of its values (`Map.Entry<String, Tag>`, `e.getValue()`)
    cleanType: (t) => (t.includes('@') ? withoutAnnotations(t) : t).replace(/\b(?:Map\.)?Entry</g, 'Map<'),
    recordAccessors: true,
    nestedTypes: true, // `Token.Comment` names the class Comment nested in Token
    typePaths: true,   // `java.util.Date`: the package says which Date
    // an anonymous class (`new Transformer<>() {…}`) is `<anonymous>`, a subclass of what it instantiates
    normalizeName: (name, d) => (d.node.type === 'object_creation_expression' ? '<anonymous>' : name),
    // an enum constant with a body (`AfterBody { boolean process(…) {…} }`) is a subclass of its enum
    refineKind: (kind, d) => (d.node.type === 'enum_constant' && d.node.childForFieldName('body') ? 'class' : kind),
    implicitBases: (node) => (node.type === 'enum_constant' && node.childForFieldName('body') ? [node.parent?.parent?.childForFieldName('name')?.text].filter(Boolean) : []),
    grammar: 'java',
    extensions: ['.java'],
    family: 'jvm',
    query: JAVA_QUERY,
    implicitThis: true,
    selfNames: ['this'],
    externalReceivers: new Set(['System', 'Math', 'Arrays', 'Collections', 'Objects', 'String', 'Integer', 'Long',
        'Double', 'Boolean', 'Optional', 'Stream', 'Collectors', 'LoggerFactory', 'log', 'logger', 'LOG', 'LOGGER',
        'Assertions', 'Assert', 'Mockito', 'assertThat']),
    // a class that is neither imported nor of java.lang is one of the file's own package
    wellKnown: (name, from, { imports }) => (from != null ? JAVA_LIBRARIES.test(from)
        : JAVA_LANG.has(name) || !/^[A-Z][a-z]/.test(name) || imports.some(i => i.wildcard && JAVA_LIBRARIES.test(i.source))),
    builtinCalls: new Set(['assertEquals', 'assertTrue', 'assertFalse', 'assertNotNull', 'assertNull', 'assertThat',
        'when', 'verify', 'mock', 'any', 'eq', 'println', 'printf', 'format', 'valueOf', 'toString', 'equals',
        'hashCode', 'getClass', 'super', 'this']),
    testFile: /(^|\/)src\/test\/|Tests?\.java$|IT\.java$/,
    commentTypes: ['block_comment', 'line_comment'],
    parseImport: javaImport,
    isExported: (node) => /\bpublic\b/.test(modifiersText(node)) || node.parent?.type === 'interface_body',
    visibility: (node) => { const m = modifiersText(node); return /\bprivate\b/.test(m) ? 'private' : /\bprotected\b/.test(m) ? 'protected' : /\bpublic\b/.test(m) ? 'public' : null; },
    isPrimitiveType: (t) => JAVA_BUILTIN_TYPES.has(t) || /^(int|long|double|float|boolean|char|byte|short|void)$/.test(t),
    elementTypes: new Set(['List', 'ArrayList', 'LinkedList', 'Collection', 'Set', 'HashSet', 'TreeSet', 'LinkedHashSet', 'SortedSet', 'NavigableSet',
        'Iterable', 'Iterator', 'ListIterator', 'Stream', 'Optional', 'Queue', 'Deque', 'ArrayDeque', 'PriorityQueue', 'Vector', 'CopyOnWriteArrayList', 'BlockingQueue']),
    elementMethods: new Set(['get', 'getFirst', 'getLast', 'peek', 'poll', 'pop', 'element', 'first', 'last', 'next', 'previous', 'remove', 'take', 'orElse', 'orElseThrow', 'orElseGet']),
    // (an Optional is a collection of one at most)
    sameElements: new Set(['stream', 'parallelStream', 'filter', 'sorted', 'distinct', 'limit', 'skip', 'takeWhile', 'dropWhile', 'iterator', 'listIterator', 'subList', 'reversed', 'parallel', 'sequential',
        'findFirst', 'findAny', 'max', 'min', 'or']),
    callbackElements: new Map([...['forEach', 'forEachOrdered', 'filter', 'map', 'flatMap', 'mapToInt', 'mapToLong', 'mapToDouble', 'mapToObj', 'anyMatch', 'allMatch', 'noneMatch', 'peek', 'takeWhile', 'dropWhile',
        'removeIf', 'replaceAll', 'ifPresent', 'ifPresentOrElse'].map(m => [m, [0]]), ...['sorted', 'sort', 'max', 'min', 'reduce', 'reduce/1'].map(m => [m, [0, 1]]), ['forEach(2)', [1]]]),
    typedCallbacks: true,
    // the functional interfaces of java.util.function: the type argument each parameter of the lambda takes
    functionalTypes: new Map([...['Consumer', 'Predicate', 'Function', 'UnaryOperator', 'ToIntFunction', 'ToLongFunction', 'ToDoubleFunction', 'ObjIntConsumer', 'ObjLongConsumer'].map(t => [t, [0]]),
        ...['BiConsumer', 'BiPredicate', 'BiFunction', 'ToIntBiFunction', 'ToLongBiFunction', 'ToDoubleBiFunction'].map(t => [t, [0, 1]]), ...['BinaryOperator', 'Comparator'].map(t => [t, [0, 0]])]),
    mapTypes: new Set(['Map', 'HashMap', 'TreeMap', 'LinkedHashMap', 'ConcurrentHashMap', 'SortedMap', 'NavigableMap', 'ConcurrentMap', 'EnumMap']),
    mapMethods: new Set(['get', 'getValue', 'getOrDefault', 'remove', 'put', 'putIfAbsent', 'computeIfAbsent', 'compute', 'merge']),
    mapValueMethods: new Set(['values']),
    mapEntryMethods: new Set(['entrySet']),
    enumMethods: new Map([['valueOf', 'one'], ['values', 'all']]),
    decoratorsOf(node) {
        const m = node.namedChildren.find(c => c.type === 'modifiers');
        if (!m) return [];
        return m.namedChildren.filter(c => c.type === 'annotation' || c.type === 'marker_annotation')
            .map(a => a.childForFieldName('name')?.text).filter(Boolean).slice(0, 8);
    },
    fileInfo: javaFileInfo,
    bodyField: 'body',
};

/**
 * JavaScript / TypeScript / TSX extraction specs.
 *
 * Captures follow the engine convention (see ../extract.mjs):
 *   @def.<kind> + @name [+ @owner]        a definition
 *   @ref.<kind> + @name [+ @recv]         a reference (call/new/type/inherit/decorator/value)
 *   @import                               an import/export-from statement (parsed by the hook)
 *   @import.require + @src                a CommonJS require() call
 *   @bind + @bind.name + @bind.(type|new|call|expr|elem)    local variable → type evidence
 *   @field + @field.name + @field.(type|new|expr)           class field → type evidence
 * (`expr` = the initialiser expression, `elem` = a collection whose element the name is bound to)
 */

// what a declaration at the top of a file names: `let app;`, `export const { auth, signIn: login } = NextAuth(config)`, `const [Provider, useIt] = create()`
// (and patterns in patterns: `const { deep: { inner, list: [first] } } = config`)
const declared = (depth) => `
  (identifier) @name
  (object_pattern [(shorthand_property_identifier_pattern) @name (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name)
    (pair_pattern value: [${depth ? declared(depth - 1) : '(identifier) @name'} (assignment_pattern left: (identifier) @name)]) (rest_pattern (identifier) @name)])
  (array_pattern [${depth ? declared(depth - 1) : '(identifier) @name'} (assignment_pattern left: (identifier) @name) (rest_pattern (identifier) @name)])`;
const DECLARED = `[${declared(2)}]`;
const DEFS_COMMON = `
(function_declaration name: (identifier) @name) @def.function
(generator_function_declaration name: (identifier) @name) @def.function
(class_declaration name: (_) @name) @def.class
(class name: (_) @name) @def.class
(class "class" @name !name) @def.class
(method_definition name: (_) @name) @def.method
(lexical_declaration (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression) (generator_function)]) @def.function)
(variable_declaration (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression) (generator_function)]) @def.function)
(variable_declarator name: (identifier) @name value: (class)) @def.class
(lexical_declaration (variable_declarator name: (identifier) @name value: (_)) @def.variable)
(variable_declaration (variable_declarator name: (identifier) @name value: (_)) @def.variable)
${['program', 'export_statement'].map(top => `(${top} [(lexical_declaration (variable_declarator name: ${DECLARED}) @def.variable) (variable_declaration (variable_declarator name: ${DECLARED}) @def.variable)])`).join('\n')}
(assignment_expression
  left: (member_expression
    object: (member_expression object: (identifier) @owner property: (property_identifier) @_proto)
    property: (property_identifier) @name)
  right: [(function_expression) (arrow_function)]
  (#eq? @_proto "prototype")) @def.method
(expression_statement (assignment_expression
  left: (member_expression object: (identifier) @owner property: (property_identifier) @name)
  right: [(function_expression) (arrow_function)])) @def.function
(expression_statement (assignment_expression
  left: (member_expression object: (member_expression object: (identifier) @_m property: (property_identifier) @_e) property: (property_identifier) @name)
  right: [(function_expression) (arrow_function)]
  (#eq? @_m "module") (#eq? @_e "exports"))) @def.function
(pair key: (property_identifier) @name value: [(function_expression) (arrow_function)]) @def.method
(export_statement "default" value: [(function_expression) (arrow_function) (object) (call_expression) (binary_expression) (class)] @name) @def.function
(export_statement "default" declaration: [(function_declaration !name) (class_declaration !name)] @name) @def.function
`;

const DEFS_JS = `
(field_definition property: (_) @name value: [(arrow_function) (function_expression)]) @def.method
(field_definition property: (_) @name value: (class)) @def.class
(field_definition property: (_) @name) @def.field
`;

const DEFS_TS = `
(ambient_declaration [(lexical_declaration (variable_declarator name: (identifier) @name type: (type_annotation (_) @type)) @def.variable) (variable_declaration (variable_declarator name: (identifier) @name type: (type_annotation (_) @type)) @def.variable)])
(function_signature name: (identifier) @name) @def.function
(abstract_class_declaration name: (type_identifier) @name) @def.class
(interface_declaration name: (type_identifier) @name) @def.interface
(type_alias_declaration name: (type_identifier) @name) @def.type
(enum_declaration name: (identifier) @name) @def.enum
(enum_body name: (property_identifier) @name @def.constant)
(enum_assignment name: [(property_identifier) @name (string (string_fragment) @name)]) @def.constant
(internal_module name: (_) @name) @def.module
(module name: (_) @name) @def.module
(method_signature name: (_) @name) @def.method
(abstract_method_signature name: (_) @name) @def.method
(public_field_definition name: (_) @name value: [(arrow_function) (function_expression)]) @def.method
(public_field_definition name: (_) @name value: (class)) @def.class
(public_field_definition name: (_) @name) @def.field
(required_parameter (accessibility_modifier) pattern: (identifier) @name) @def.field
(required_parameter "readonly" pattern: (identifier) @name) @def.field
(optional_parameter (accessibility_modifier) pattern: (identifier) @name) @def.field
(property_signature name: (_) @name) @def.field
(function_declaration name: (identifier) @name return_type: (type_annotation (_) @type)) @def.function
(function_signature name: (identifier) @name return_type: (type_annotation (_) @type)) @def.function
(method_definition name: (_) @name return_type: (type_annotation (_) @type)) @def.method
(method_signature name: (_) @name return_type: (type_annotation (_) @type)) @def.method
(abstract_method_signature name: (_) @name return_type: (type_annotation (_) @type)) @def.method
(lexical_declaration (variable_declarator name: (identifier) @name value: (arrow_function return_type: (type_annotation (_) @type))) @def.function)
(public_field_definition name: (_) @name type: (type_annotation (_) @type)) @def.field
(property_signature name: (_) @name type: (type_annotation (_) @type)) @def.field
(class_declaration name: (_) @name (class_heritage (extends_clause) @type)) @def.class
(abstract_class_declaration name: (_) @name (class_heritage (extends_clause) @type)) @def.class
(class name: (_) @name (class_heritage (extends_clause) @type)) @def.class
(class "class" @name !name (class_heritage (extends_clause) @type)) @def.class
(variable_declarator name: (identifier) @name value: (class (class_heritage (extends_clause) @type))) @def.class
(required_parameter (accessibility_modifier) pattern: (identifier) @name type: (type_annotation (_) @type)) @def.field
(required_parameter "readonly" pattern: (identifier) @name type: (type_annotation (_) @type)) @def.field
(optional_parameter (accessibility_modifier) pattern: (identifier) @name type: (type_annotation (_) @type)) @def.field
`;

const REFS_COMMON = `
(call_expression function: (identifier) @name) @ref.call
(call_expression function: (member_expression object: (_) @recv property: (_) @name)) @ref.call
(call_expression function: (await_expression (identifier) @name)) @ref.call
(call_expression function: (await_expression (member_expression object: (_) @recv property: (_) @name))) @ref.call
(new_expression constructor: (identifier) @name) @ref.new
(new_expression constructor: (member_expression object: (_) @recv property: (_) @name)) @ref.new
(decorator (identifier) @name) @ref.decorator
(decorator (call_expression function: (identifier) @name)) @ref.decorator
(decorator (call_expression function: (member_expression object: (_) @recv property: (_) @name))) @ref.decorator
(arguments (identifier) @name) @ref.value
(pair value: (identifier) @name) @ref.value
(array (identifier) @name) @ref.value
(shorthand_property_identifier) @name @ref.value
(export_statement (export_clause (export_specifier name: (identifier) @name)) !source) @ref.value
(member_expression object: (_) @recv property: [(property_identifier) (private_property_identifier)] @name) @ref.read
(subscript_expression object: (_) @recv index: (string (string_fragment) @name)) @ref.read
(call_expression function: (subscript_expression object: (_) @recv index: (string (string_fragment) @name))) @ref.call
(member_expression object: (identifier) @name) @ref.value
(binary_expression operator: "instanceof" right: (identifier) @name) @ref.type
(computed_property_name (identifier) @name) @ref.value
(computed_property_name (member_expression object: (_) @recv property: (property_identifier) @name)) @ref.read
(unary_expression operator: "typeof" argument: (identifier) @name) @ref.value
(arrow_function body: (identifier) @name) @ref.value
(ternary_expression consequence: (identifier) @name) @ref.value
(ternary_expression alternative: (identifier) @name) @ref.value
(return_statement (identifier) @name) @ref.value
(variable_declarator value: (identifier) @name) @ref.value
(assignment_expression right: (identifier) @name) @ref.value
(object (pair key: (property_identifier) @name)) @ref.key
(variable_declarator name: (object_pattern (shorthand_property_identifier_pattern) @name) value: (_) @recv) @ref.read
(variable_declarator name: (object_pattern (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name)) value: (_) @recv) @ref.read
(variable_declarator name: (object_pattern (pair_pattern key: (property_identifier) @name)) value: (_) @recv) @ref.read
(for_in_statement left: (object_pattern (shorthand_property_identifier_pattern) @name) "of" right: (_) @recv.elem) @ref.read
(for_in_statement left: (object_pattern (pair_pattern key: (property_identifier) @name)) "of" right: (_) @recv.elem) @ref.read
(for_in_statement left: (array_pattern . (_) . (object_pattern [(shorthand_property_identifier_pattern) @name (pair_pattern key: (property_identifier) @name)])) "of" right: (_) @recv.entries) @ref.read
`;

// (a tag that starts in lower case is the platform's: `<label>` is no use of a function `label`)
const REFS_JSX = `
((jsx_opening_element name: (identifier) @name) @ref.call (#not-match? @name "^[a-z]"))
((jsx_self_closing_element name: (identifier) @name) @ref.call (#not-match? @name "^[a-z]"))
(jsx_opening_element name: (member_expression object: (_) @recv property: (_) @name)) @ref.call
(jsx_self_closing_element name: (member_expression object: (_) @recv property: (_) @name)) @ref.call
`;

const REFS_JS = `
(class_heritage (identifier) @name) @ref.inherit
(class_heritage (member_expression object: (_) @recv property: (_) @name)) @ref.inherit
`;

const REFS_TS = `
(extends_clause value: (identifier) @name) @ref.inherit
(extends_clause value: (member_expression object: (_) @recv property: (_) @name)) @ref.inherit
(implements_clause (type_identifier) @name) @ref.inherit
(implements_clause (generic_type name: (type_identifier) @name)) @ref.inherit
(extends_type_clause type: (type_identifier) @name) @ref.inherit
(extends_type_clause type: (generic_type name: (type_identifier) @name)) @ref.inherit
(extends_type_clause type: (generic_type name: (type_identifier) @w type_arguments: (type_arguments . (type_identifier) @name)) (#match? @w "^(Omit|Pick|Partial|Required|Readonly)$")) @ref.inherit
(extends_type_clause type: (generic_type name: (type_identifier) @w type_arguments: (type_arguments . (generic_type name: (type_identifier) @name))) (#match? @w "^(Omit|Pick|Partial|Required|Readonly)$")) @ref.inherit
(type_identifier) @name @ref.type
(nested_type_identifier module: (_) @recv name: (type_identifier) @name) @ref.type
(required_parameter pattern: (object_pattern (shorthand_property_identifier_pattern) @name) type: (type_annotation (_) @recv)) @ref.read
(required_parameter pattern: (object_pattern (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name)) type: (type_annotation (_) @recv)) @ref.read
(required_parameter pattern: (object_pattern (pair_pattern key: (property_identifier) @name)) type: (type_annotation (_) @recv)) @ref.read
(lookup_type (type_identifier) @recv (literal_type (string (string_fragment) @name))) @ref.read
(as_expression . (identifier) @name) @ref.value
(satisfies_expression . (identifier) @name) @ref.value
(non_null_expression (identifier) @name) @ref.value
(call_expression function: (non_null_expression (identifier) @name)) @ref.call
(type_query (identifier) @name) @ref.value
(type_query (member_expression object: (_) @recv property: (property_identifier) @name)) @ref.type
`;

const IMPORTS_COMMON = `
(import_statement) @import
(export_statement) @import
(assignment_expression left: (member_expression object: (identifier) @_m) (#match? @_m "^(module|exports)$")) @import
(assignment_expression left: (member_expression object: (member_expression object: (identifier) @_m property: (property_identifier) @_e)) (#eq? @_m "module") (#eq? @_e "exports")) @import
(call_expression function: (identifier) @_req arguments: (arguments . (string) @src) (#eq? @_req "require")) @import.require

[(arrow_function) (function_expression) (generator_function)] @scope
[(statement_block) (for_statement) (for_in_statement) (catch_clause) (switch_body)] @scope.block
(return_statement (_) @ret)
(arrow_function body: [(call_expression) (new_expression) (member_expression) (identifier) (await_expression) (parenthesized_expression) (this) (subscript_expression) (binary_expression) (ternary_expression)] @ret)
`;

const BINDINGS_COMMON = `
(variable_declarator name: (identifier) @bind.name value: (_) @bind.expr) @bind
(for_in_statement left: (identifier) @bind.name "of" right: (_) @bind.elem) @bind
(for_in_statement left: (object_pattern (shorthand_property_identifier_pattern) @bind.name @bind.key) "of" right: (_) @bind.elem) @bind
(for_in_statement left: (object_pattern (pair_pattern key: (property_identifier) @bind.key value: (identifier) @bind.name)) "of" right: (_) @bind.elem) @bind
(for_in_statement left: (array_pattern . (_) . (identifier) @bind.name) "of" right: (_) @bind.entries) @bind
(call_expression function: [(identifier) (member_expression)] @cb.fn arguments: (arguments [(arrow_function) (function_expression)] @cb.arg)) @cb
(new_expression constructor: (identifier) @cb.fn arguments: (arguments [(arrow_function) (function_expression)] @cb.arg)) @cb
(assignment_expression left: (member_expression object: (this) property: (property_identifier) @field.name) right: (_) @field.expr) @field
(augmented_assignment_expression left: (member_expression object: (this) property: (property_identifier) @field.name) operator: ["??=" "||="] right: (_) @field.expr) @field
`;

const BINDINGS_TS = `
(variable_declarator name: (identifier) @bind.name type: (type_annotation (_) @bind.type)) @bind
(required_parameter pattern: (identifier) @bind.name type: (type_annotation (_) @bind.type)) @bind
(optional_parameter pattern: (identifier) @bind.name type: (type_annotation (_) @bind.type)) @bind
(variable_declarator name: (object_pattern (pair_pattern key: (property_identifier) @bind.key value: (identifier) @bind.name)) value: (_) @bind.expr) @bind
(variable_declarator name: (object_pattern (shorthand_property_identifier_pattern) @bind.name @bind.key) value: (_) @bind.expr) @bind
(required_parameter pattern: (object_pattern (pair_pattern key: (property_identifier) @bind.key value: (identifier) @bind.name)) type: (type_annotation (_) @bind.of)) @bind
(required_parameter pattern: (object_pattern (shorthand_property_identifier_pattern) @bind.name @bind.key) type: (type_annotation (_) @bind.of)) @bind
(public_field_definition name: (property_identifier) @field.name type: (type_annotation (_) @field.type)) @field
(public_field_definition name: (property_identifier) @field.name value: (_) @field.expr) @field
(required_parameter (accessibility_modifier) pattern: (identifier) @field.name type: (type_annotation (_) @field.type)) @field
(required_parameter "readonly" pattern: (identifier) @field.name type: (type_annotation (_) @field.type)) @field
(optional_parameter (accessibility_modifier) pattern: (identifier) @field.name type: (type_annotation (_) @field.type)) @field
`;

// the names a function declares (see localRange)
const LOCALS_COMMON = `
(variable_declarator name: (identifier) @local)
(for_in_statement left: (identifier) @local)
(catch_clause parameter: (identifier) @local)
(arrow_function parameter: (identifier) @local)
(shorthand_property_identifier_pattern) @local
(pair_pattern value: (identifier) @local)
(array_pattern (identifier) @local)
(rest_pattern (identifier) @local)
(assignment_pattern left: (identifier) @local)
`;
const LOCALS_TS = `
(required_parameter pattern: (identifier) @local)
(optional_parameter pattern: (identifier) @local)
`;
const LOCALS_JS = '(formal_parameters (identifier) @local)\n';

// where an identifier names something without using it (the node around it → its field there, or true for any)
const NAMING = {
    import_specifier: true, import_clause: true, namespace_import: true, import_require_clause: true, import_alias: true, export_specifier: true, namespace_export: true,
    function_expression: 'name', generator_function: 'name', function_signature: 'name', class: 'name', module: 'name', internal_module: 'name', index_signature: 'name',
    jsx_closing_element: true, jsx_opening_element: 'name', jsx_self_closing_element: 'name', // (a component's is read by the queries)
};

/** Is what `node` declares the whole function's, whatever block it stands in (`var`)? */
function functionScoped(node) {
    let p = node;
    while (p && /_pattern$|^(shorthand_property_)?identifier$/.test(p.type)) p = p.parent;
    return p?.type === 'variable_declarator' && p.parent?.type === 'variable_declaration';
}

/**
 * Where the name that `node` declares holds: true for the whole function around it (a parameter, a `var`), [start, end) for the
 * block, loop or `catch` it is declared in; false when it declares none there: the target of an assignment, a `require` (whose
 * name is the module's).
 */
function localRange(node) {
    let p = node.parent;
    while (p && /_pattern$/.test(p.type)) p = p.parent;
    const within = (n) => (n ? [n.startIndex, n.endIndex] : false);
    switch (p?.type) {
        case 'required_parameter': case 'optional_parameter': case 'formal_parameters': case 'arrow_function': return true;
        case 'catch_clause': return within(p);
        case 'for_in_statement': return p.childForFieldName('kind') ? within(p) : false;
        case 'variable_declarator': {
            if (/^(await\s+)?(require|import)\s*\(/.test(p.childForFieldName('value')?.text ?? '')) return false;
            const decl = p.parent, around = decl?.parent;
            if (decl?.type === 'variable_declaration') return true; // `var`: the whole function's
            return within(around?.type === 'switch_case' || around?.type === 'switch_default' ? around.parent : around);
        }
        default: return false;
    }
}

const BINDINGS_JS = `
(field_definition property: (property_identifier) @field.name value: (_) @field.expr) @field
`;

const FUNCTION_NODES = new Set(['function_declaration', 'function_expression', 'generator_function', 'generator_function_declaration', 'method_definition', 'arrow_function']);

// the arguments of each call, by node: where each stands, and the first spread among them (a call may have thousands of literals)
const argumentsOf = new WeakMap();
function argumentIndex(args, node) {
    const calls = argumentsOf.get(args.tree) ?? argumentsOf.set(args.tree, new Map()).get(args.tree);
    let at = calls.get(args.id);
    if (!at) {
        at = { index: new Map(), spread: Infinity };
        for (const c of args.namedChildren) {
            if (c.type === 'comment') continue;
            if (c.type === 'spread_element' && at.spread === Infinity) at.spread = at.index.size;
            at.index.set(c.id, at.index.size);
        }
        calls.set(args.id, at);
    }
    const i = at.index.get(node.id) ?? -1;
    return i > at.spread ? -1 : i;
}

/**
 * What an object literal is written against, read off the syntax around it — the type its keys are
 * members of (`{ instance: null }` handed to `new InstanceWrapper(…)` sets InstanceWrapper.instance):
 *   { type }            a type as written: an annotation, a cast, the return type of the function
 *   { call, fn, i, isNew }  argument i of a call or construction: the type of that parameter
 *   { member, key }     the value of `key` in another literal
 *   { element }         an element of an array literal
 *   { elementOf }       an element of the collection that expression is
 *   { assign }          the expression it is assigned to
 * null where the syntax does not say (an untyped variable, a spread before it in the arguments).
 */
function literalContext(obj) {
    let n = obj, p = n.parent;
    while (p && (p.type === 'parenthesized_expression' || p.type === 'non_null_expression' || ((p.type === 'as_expression' || p.type === 'satisfies_expression') && /\bas\s+const$/.test(p.text)))) { n = p; p = p.parent; }
    if (!p) return null;
    const is = (field) => p.childForFieldName(field)?.id === n.id;
    switch (p.type) {
        case 'as_expression': case 'satisfies_expression': {
            const type = p.namedChildren[p.namedChildCount - 1];
            return type && type.id !== n.id ? { type: type.text } : null;
        }
        case 'variable_declarator': case 'public_field_definition': case 'required_parameter': case 'optional_parameter': {
            const type = is('value') ? p.childForFieldName('type')?.namedChildren[0] : null;
            return type ? { type: type.text } : null;
        }
        case 'arguments': {
            const call = p.parent;
            if (call?.type !== 'call_expression' && call?.type !== 'new_expression') return null;
            const i = argumentIndex(p, n);
            if (i < 0) return null;
            const isNew = call.type === 'new_expression';
            const fn = call.childForFieldName(isNew ? 'constructor' : 'function');
            // `routes.push({…})`: an element of the collection
            if (!isNew && fn?.type === 'member_expression' && /^(push|unshift|add)$/.test(fn.childForFieldName('property')?.text ?? '')) return { elementOf: fn.childForFieldName('object') };
            return fn ? { call, fn, i, isNew } : null;
        }
        case 'pair': {
            const key = p.childForFieldName('key');
            return is('value') && key?.type === 'property_identifier' && p.parent?.type === 'object' ? { member: p.parent, key: key.text } : null;
        }
        case 'array': return { element: p };
        case 'assignment_expression': return is('right') && p.childForFieldName('left') ? { assign: p.childForFieldName('left') } : null;
        case 'return_statement': case 'arrow_function': {
            if (p.type === 'arrow_function' && !is('body')) return null;
            let f = p;
            while (f && !FUNCTION_NODES.has(f.type)) f = f.parent;
            const type = f?.childForFieldName('return_type')?.namedChildren[0];
            return type ? { type: type.text } : null;
        }
        default: return null;
    }
}

// Wrappers whose members are reached through the wrapped type (after await / by convention).
const TRANSPARENT_TYPES = new Set(['Promise', 'PromiseLike', 'Awaited', 'Readonly', 'Partial', 'Required', 'NonNullable', 'DeepPartial', 'DeepReadonly', 'Mutable', 'Pick', 'Omit']);
/** The operands of `A | B | C` (or `A & B & C`), which nests to the left, a level for each operator: read as the list it is. */
function operands(n) {
    const out = [], open = [n];
    while (open.length) { const c = open.pop(); if (c.type === n.type) open.push(...c.namedChildren.reverse()); else out.push(c); }
    return out;
}

/**
 * What a type alias has the members of: `type E = Pick<Entry, 'a'>`, `type E = Entry & { b: B }`,
 * `type E = Readonly<Entry>` — each named type it is made of (through the wrappers above).
 */
function aliasBases(node) {
    if (node.type !== 'type_alias_declaration') return [];
    const value = node.childForFieldName('value');
    const out = [];
    const visit = (n, depth = 0) => {
        if (!n || depth > 4) return;
        if (n.type === 'intersection_type' || n.type === 'parenthesized_type') { for (const c of operands(n)) visit(c, depth + 1); return; }
        if (n.type === 'type_identifier') { out.push(n.text); return; }
        if (n.type === 'nested_type_identifier') { out.push(n.text); return; }
        if (n.type === 'generic_type') {
            const name = n.childForFieldName('name')?.text;
            if (TRANSPARENT_TYPES.has(name)) visit(n.childForFieldName('type_arguments')?.namedChildren[0], depth + 1);
            else if (name) out.push(name);
        }
    };
    visit(value);
    return out.filter(Boolean);
}

/**
 * The named alternatives of a union alias: `type Provider = ClassProvider | ValueProvider<T>`;
 * `Common & (A | B)` has the members of Common (aliasBases) and is an A or a B.
 */
function aliasUnion(node) {
    if (node.type !== 'type_alias_declaration') return [];
    const out = [];
    const alternative = (n, depth) => {
        if (!n || depth > 6) return;
        if (n.type === 'union_type' || n.type === 'parenthesized_type') { for (const c of operands(n)) alternative(c, depth + 1); return; }
        if (n.type === 'type_identifier') out.push(n.text);
        else if (n.type === 'nested_type_identifier') out.push(n.text);
        else if (n.type === 'generic_type') {
            const name = n.childForFieldName('name')?.text;
            if (TRANSPARENT_TYPES.has(name)) alternative(n.childForFieldName('type_arguments')?.namedChildren[0], depth + 1);
            else if (name) out.push(name);
        }
    };
    const find = (n, depth) => {
        if (!n || depth > 3) return;
        if (n.type === 'union_type') alternative(n, 0);
        else if (n.type === 'intersection_type' || n.type === 'parenthesized_type') for (const c of operands(n)) find(c, depth + 1);
    };
    find(node.childForFieldName('value'), 0);
    return [...new Set(out.filter(Boolean))];
}

/**
 * For the type of a destructured parameter written in place (`({ a, b }: { a: A; b: B }) => …`):
 * the function that declares it and the parameter's position. null for anything else.
 */
function inlineParam(type) {
    const param = type?.type === 'object_type' && type.parent?.type === 'type_annotation' ? type.parent.parent : null;
    if (param?.type !== 'required_parameter' && param?.type !== 'optional_parameter') return null;
    const list = param.parent, fn = list?.parent;
    if (list?.type !== 'formal_parameters' || !fn || !FUNCTION_NODES.has(fn.type)) return null;
    const i = list.namedChildren.filter(c => c.type !== 'comment').findIndex(c => c.id === param.id);
    if (i < 0) return null;
    // a function held by a constant or a field is defined at its holder (`const f = ({ a }: {…}) => …`)
    let def = fn;
    for (let p = fn.parent, g = 0; p && g < 3; p = p.parent, g++) if (p.type === 'variable_declarator' || p.type === 'public_field_definition' || p.type === 'pair') { def = p; break; } else if (p.type !== 'parenthesized_expression') break;
    return { fn: def, i };
}

/** The keys an object literal sets, as far as it names them (tells the alternatives of a union apart). */
function literalKeys(obj) {
    const out = [];
    for (const c of obj.namedChildren) {
        const key = c.type === 'pair' ? c.childForFieldName('key') : c.type === 'method_definition' ? c.childForFieldName('name') : c.type === 'shorthand_property_identifier' ? c : null;
        if (key && (key.type === 'property_identifier' || key.type === 'shorthand_property_identifier')) out.push(key.text);
    }
    return out;
}

// Collections: `x[i]`, `for (const e of x)` and `x.forEach(e => …)` see the element type.
const ELEMENT_TYPES = new Set(['Array', 'ReadonlyArray', 'Set', 'ReadonlySet', 'Iterable', 'IterableIterator', 'Iterator', 'AsyncIterable', 'AsyncIterableIterator', 'Generator', 'AsyncGenerator']);
// Types whose members never live in the repository.
// (`any` / `unknown` are not here: a value of that type may well be an instance of a repository class)
const PRIMITIVE_TYPES = new Set(['string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'void', 'never', 'undefined', 'null',
    'String', 'Number', 'Boolean', 'Object', 'Function', 'Date', 'RegExp', 'Map', 'WeakMap', 'WeakSet', 'Record', 'Error', 'Buffer',
    'ArrayBuffer', 'Uint8Array', 'DataView', 'URL', 'URLSearchParams', 'Headers', 'Request', 'Response', 'AbortController', 'AbortSignal']);

// Ubiquitous globals whose members never resolve into the repository.
const EXTERNAL_RECEIVERS = new Set([
    'console', 'JSON', 'Math', 'Object', 'Array', 'Promise', 'Reflect', 'Number', 'String', 'Symbol',
    'Date', 'process', 'window', 'document', 'globalThis', 'Buffer', 'Intl', 'navigator', 'performance',
    'localStorage', 'sessionStorage', 'location', 'history', 'Error', 'Map', 'Set', 'WeakMap', 'RegExp',
    'module', 'exports', 'require', 'jest', 'vi', 'expect', 'assert', 'chai', 'sinon',
]);
// the modules that hand out one of them under its own name
const PLATFORM = /^(node:|bun:|deno:|@jest\/|@vitest\/|@playwright\/|@testing-library\/)|^(vitest|jest|jest-mock|expect|chai|sinon|assert|assert\/strict|buffer|process|module|url|perf_hooks|console)$/;
const BUILTIN_CALLS = new Set([
    'require', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'parseInt',
    'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
    'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'queueMicrotask', 'structuredClone', 'fetch', 'eval',
    'describe', 'it', 'test', 'expect', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'suite', 'context',
]);

// a top-level integration/ directory holds integration-test apps (nestjs, many monorepos)
const TEST_FILE_RE = /(^|\/)(__tests__|__mocks__|tests?|spec|e2e)\/|^integration\/|\.(test|spec|e2e-spec|cy)\.[cm]?[jt]sx?$/;

function stripQuotes(s) { return s.replace(/^['"`]|['"`]$/g, ''); }

/**
 * What a file hands out under another name than it is declared by, or as the module itself: `export { impl as api }`,
 * `export default router`, `module.exports = { load, store: save }`. A record like an import's with no source: the name in
 * the file (`imported`) and the one outside (`reexport`: `default`, or `module.exports` for the module's own value).
 */
function parseExport(node) {
    const out = [], add = (imported, reexport) => { if (imported) out.push({ source: null, imported, local: null, reexport }); };
    const members = (object, of) => {
        for (const p of object.namedChildren) {
            const key = p.type === 'pair' ? p.childForFieldName('key') : null, value = key && p.childForFieldName('value');
            if (p.type === 'shorthand_property_identifier') add(p.text, of + p.text);
            else if (value?.type === 'identifier') add(value.text, of + stripQuotes(key.text));
        }
    };
    if (node.type === 'export_statement') {
        const clause = node.namedChildren.find(n => n.type === 'export_clause');
        for (const spec of clause?.namedChildren ?? []) {
            const name = spec.type === 'export_specifier' ? spec.childForFieldName('name')?.text : null;
            if (name) add(stripQuotes(name), stripQuotes(spec.childForFieldName('alias')?.text ?? name));
        }
        if (node.children.some(c => c.type === 'default')) {
            let value = node.childForFieldName('value') ?? node.childForFieldName('declaration');
            add(defaultName(value), 'default');
            while (value && /^(as|satisfies|parenthesized)_expression$/.test(value.type)) value = value.firstNamedChild;
            if (value?.type === 'object') members(value, 'default.'); // `export default { list, del }`: `api.list()` where it is imported as api
        }
        else if (node.children.some(c => c.type === '=')) add(node.namedChildren.find(c => c.type === 'identifier')?.text, 'module.exports'); // `export = Foo`
        return out;
    }
    const path = node.childForFieldName('left').text.replace(/\s+/g, ''), right = node.childForFieldName('right');
    const at = /^(?:module\.)?exports\.([\w$]+)$/.exec(path)?.[1];
    if (path !== 'module.exports' && (!at || at === 'exports')) return out;
    if (at) add(right.type === 'identifier' ? right.text : null, at);
    else if (right.type === 'object') members(right, '');
    else add(defaultName(right), 'module.exports');
    out.push({ source: null, imported: null, local: null, reexport: 'module.exports' }); // (a CommonJS file: what else it hands out is not all written so)
    return out;
}

/** The name in the file of what an `export default` hands out, where it has one (`memo(Card)` is a value of its own, see `normalizeName`). */
const defaultName = (value) => (value?.type === 'identifier' ? value.text : value?.childForFieldName('name')?.text ?? null);

/** Parse an ES import / export-from statement node into import records. */
function parseImportNode(node) {
    const out = [];
    const srcNode = node.type === 'assignment_expression' ? null : node.childForFieldName('source');
    if (!srcNode) return node.type === 'import_statement' ? out : parseExport(node);
    const source = stripQuotes(srcNode.text);
    if (node.type === 'import_statement') {
        let any = false;
        for (const child of node.namedChildren) {
            if (child.type === 'import_clause') {
                for (const c of child.namedChildren) {
                    if (c.type === 'identifier') { out.push({ source, imported: 'default', local: c.text }); any = true; }
                    else if (c.type === 'namespace_import') {
                        const id = c.namedChildren.find(n => n.type === 'identifier');
                        if (id) { out.push({ source, imported: '*', local: id.text }); any = true; }
                    } else if (c.type === 'named_imports') {
                        for (const spec of c.namedChildren) {
                            if (spec.type !== 'import_specifier') continue;
                            const name = spec.childForFieldName('name')?.text;
                            const alias = spec.childForFieldName('alias')?.text;
                            if (name) { out.push({ source, imported: stripQuotes(name), local: alias || stripQuotes(name) }); any = true; }
                        }
                    }
                }
            } else if (child.type === 'import_require_clause') {
                const id = child.namedChildren.find(n => n.type === 'identifier');
                if (id) { out.push({ source, imported: '*', local: id.text }); any = true; }
            }
        }
        if (!any) out.push({ source, imported: null, local: null }); // side-effect import
    } else if (node.type === 'export_statement') {
        const clause = node.namedChildren.find(n => n.type === 'export_clause');
        const nsExport = node.namedChildren.find(n => n.type === 'namespace_export');
        if (clause) {
            for (const spec of clause.namedChildren) {
                if (spec.type !== 'export_specifier') continue;
                const name = spec.childForFieldName('name')?.text;
                const alias = spec.childForFieldName('alias')?.text;
                if (name) out.push({ source, imported: stripQuotes(name), local: null, reexport: stripQuotes(alias || name) });
            }
        } else if (nsExport) {
            const id = nsExport.namedChildren[0];
            out.push({ source, imported: '*', local: null, reexport: id ? stripQuotes(id.text) : '*' });
        } else {
            out.push({ source, imported: '*', local: null, reexport: '*' });
        }
    }
    return out;
}

/** const x = require('m') / const { a, b: c } = require('m') / require('m') */
function parseRequire(callNode, srcNode) {
    const source = stripQuotes(srcNode.text);
    let p = callNode.parent;
    if (p?.type === 'await_expression') p = p.parent;
    if (p?.type === 'variable_declarator') {
        const nameNode = p.childForFieldName('name');
        if (nameNode?.type === 'identifier') return [{ source, imported: '*', local: nameNode.text }];
        if (nameNode?.type === 'object_pattern') {
            const out = [];
            for (const c of nameNode.namedChildren) {
                if (c.type === 'shorthand_property_identifier_pattern') out.push({ source, imported: c.text, local: c.text });
                else if (c.type === 'pair_pattern') {
                    const k = c.childForFieldName('key')?.text, v = c.childForFieldName('value');
                    if (k && v?.type === 'identifier') out.push({ source, imported: k, local: v.text });
                }
            }
            if (out.length) return out;
        }
    }
    // `module.exports = require('./lib')`, `exports.Route = require('./route')`: handed on
    const to = p?.type === 'assignment_expression' ? /^(?:module\.)?exports(?:\.([\w$]+))?$/.exec(p.childForFieldName('left').text) : null;
    if (to) return [{ source, imported: 'module.exports', local: null, reexport: to[1] && to[1] !== 'exports' ? to[1] : 'module.exports' }, ...(to[1] && to[1] !== 'exports' ? [] : [{ source, imported: '*', local: null, reexport: '*' }])];
    return [{ source, imported: null, local: null }];
}

// what names a class expression (`const X = class {}`, a field, a default export) is the definition
const CLASS_HOLDERS = new Set(['variable_declarator', 'public_field_definition', 'field_definition', 'export_statement']);
const isAnonymousClass = (node) => node.type === 'class' && !node.childForFieldName('name');
// (nor does the name it gives itself, which only its own body sees: `const X = class X {}`)
const isHeldClass = (node) => node.type === 'class' && CLASS_HOLDERS.has(node.parent?.type);

/**
 * The name of an anonymous class expression: what importers call it when it is a CommonJS export
 * (`module.exports = class …`, `exports.Foo = class …`), else `<anonymous>` (`return class extends
 * ModuleRef {…}`, `{ useClass: class {…} }`), a name no code can refer to. It is a symbol of its
 * own so that `this` in its methods is an instance of it and its bases.
 */
function anonymousClassName(node, relPath) {
    const p = node.parent;
    const left = p?.type === 'assignment_expression' && p.childForFieldName('right')?.id === node.id ? p.childForFieldName('left') : null;
    const target = left?.type === 'member_expression' ? left.text.replace(/\s+/g, '') : '';
    if (target === 'module.exports') return fileStem(relPath) || '<anonymous>';
    if (/^(module\.)?exports\.[A-Za-z_$][\w$]*$/.test(target)) return target.slice(target.lastIndexOf('.') + 1);
    return '<anonymous>';
}

/** What importers call a module's default export: its file name in camel case (`index` → its directory). */
function fileStem(relPath) {
    const base = String(relPath ?? '').split('/').pop().replace(/\.[^.]+$/, '');
    const stem = base === 'index' ? String(relPath).split('/').slice(-2, -1)[0] ?? base : base;
    return stem.replace(/[-_.](\w)/g, (_, c) => c.toUpperCase()) || null;
}

/** The argument of a call on `on` (`Array.from(xs)`, `Object.entries(o)`) that is given nothing else, else null. */
function onlyArgument(node, on, method) {
    const fn = node.type === 'call_expression' ? node.childForFieldName('function') : null;
    const object = fn?.type === 'member_expression' ? fn.childForFieldName('object') : null;
    if (object?.type !== 'identifier' || object.text !== on || fn.childForFieldName('property')?.text !== method) return null;
    const args = node.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment') ?? [];
    return args.length === 1 && args[0].type !== 'spread_element' ? args[0] : null;
}

/** What `Array.from(xs)`, `[...xs]`, `new Set(xs)` (the elements of xs) and `Object.values(o)` hold, in the words of `describe`, else null. */
function collectionSource(node, describe) {
    if (node.type === 'array') return node.firstNamedChild?.type === 'spread_element' ? describe(node.firstNamedChild.namedChildren[0]) : null;
    if (node.type === 'new_expression') {
        const args = node.childForFieldName('constructor')?.text === 'Set' && !node.childForFieldName('type_arguments') ? node.childForFieldName('arguments')?.namedChildren ?? [] : [];
        return args.length === 1 && !/^(array|comment|null|undefined)$/.test(args[0].type) ? describe(args[0]) : null;
    }
    const from = onlyArgument(node, 'Array', 'from');
    if (from) return describe(from);
    const of = onlyArgument(node, 'Object', 'values'), d = of ? describe(of) : null;
    return d && /^[\w$.()[\]]+$/.test(d) ? d + '.values()' : null;
}

/** The map whose entries `node` gives (`map` itself, `map.entries()`, `Object.entries(o)`), in the words of `describe`; `written`: only where it says so. */
function entriesOf(node, describe, written = false) {
    const of = onlyArgument(node, 'Object', 'entries');
    if (of) return describe(of);
    const fn = node.type === 'call_expression' ? node.childForFieldName('function') : null;
    if (fn?.type === 'member_expression' && fn.childForFieldName('property')?.text === 'entries') return describe(fn.childForFieldName('object'));
    return written ? null : describe(node);
}

// methods that hand their callback an element of the collection (at these positions), or what the value they are called on is of
const FIRST = [0];
const CALLBACK_ELEMENTS = new Map([...['forEach', 'map', 'filter', 'find', 'findLast', 'findIndex', 'findLastIndex', 'some', 'every', 'flatMap'].map(m => [m, FIRST]),
    ['reduce', [1]], ['reduceRight', [1]], ['sort', [0, 1]], ['toSorted', [0, 1]], ['then', 'value']]);

/** The names an object pattern takes apart (`{ a, b: c, d = 1 }`): the key, and what holds it (null where it is taken apart in turn). */
function patternKeys(pattern) {
    const out = [];
    for (const p of pattern.namedChildren) {
        const one = p.type === 'object_assignment_pattern' ? p.childForFieldName('left') : p;
        if (one?.type === 'shorthand_property_identifier_pattern') out.push({ key: one, name: one });
        else if (one?.type === 'pair_pattern') {
            const key = one.childForFieldName('key'), value = one.childForFieldName('value');
            if (key?.type === 'property_identifier') out.push({ key, name: value?.type === 'identifier' ? value : null });
        }
    }
    return out;
}

/** `const x = require('y')` / `const x = require('y').z` / `const {a} = require('y')` are imports, not definitions. */
function isRequireBinding(node) {
    const decl = node.type === 'variable_declarator' ? node : node.namedChildren?.find(c => c.type === 'variable_declarator');
    const v = decl?.childForFieldName('value');
    return !!v && /^(await\s+)?require\s*\(/.test(v.text);
}

function isModuleLevel(node) {
    // a variable declarator is module-level if its declaration sits in the program, exported or `declare`d, or in a namespace
    let p = (node.type === 'variable_declarator' ? node.parent : node)?.parent;
    if (p?.type === 'enum_body' || p?.type === 'enum_assignment') return true; // (a member of an enum, wherever that is)
    while (p?.type === 'export_statement' || p?.type === 'ambient_declaration') p = p.parent;
    return p?.type === 'program' || (p?.type === 'statement_block' && ['internal_module', 'module'].includes(p.parent?.type));
}

/** `declare const X: T` with no `export`: a file that uses it does not say where it comes from, so only a constant's name (`__DEV__`) is recorded, and read wherever it is written. */
const isAmbient = (node) => node.parent?.parent?.type === 'ambient_declaration' && node.parent.parent.parent?.type !== 'export_statement';
const CONSTANT_NAME = /^_*[A-Z][A-Z0-9]+(_[A-Z0-9]+)*_*$/;

/** Is a definition exported by its own declaration: 1 under its name, 2 as the module's default; 3 where every file sees it (`declare global { … }`). */
function isExported(defNode) {
    let n = defNode;
    for (let a = n.parent, g = 0; a && g < 4; a = a.parent, g++) if (a.type === 'ambient_declaration' && a.children.some(c => c.type === 'global')) return 3;
    // `export default function () {…}` / `export default {…}`: the statement is the definition
    if (n.type === 'export_statement') return 2;
    if (n.type === 'variable_declarator') n = n.parent;
    const p = n.parent?.type === 'ambient_declaration' || n.parent?.type === 'expression_statement' ? n.parent.parent : n.parent; // (`export declare class Db`)
    if (p?.type === 'export_statement') return p.children.some(c => c.type === 'default') ? 2 : 1;
    // `module.exports.x = ...`, `exports.x = ...`
    if (defNode.type === 'expression_statement') return /^(module\.)?exports\./.test(defNode.text);
    return false;
}

function visibility(defNode) {
    for (const c of defNode.children) {
        if (c.type === 'accessibility_modifier') return c.text; // public/private/protected
    }
    const name = defNode.childForFieldName('name');
    if (name?.type === 'private_property_identifier') return 'private';
    return null;
}

// names in a doc comment's types that are the language's own: never a reference
const DOC_NOISE = new Set(['string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'void', 'never', 'undefined', 'null', 'any', 'unknown', 'this', 'true', 'false',
    'Object', 'String', 'Number', 'Boolean', 'Function', 'Array', 'Promise', 'Date', 'Error', 'RegExp', 'Map', 'Set', 'Record', 'Partial', 'typeof', 'keyof', 'function', 'new', 'in', 'is', 'extends']);
/**
 * What a doc comment names: `{@link Name}` and `{@link Name#member}`, the types of `@param {T}`,
 * `@returns {T}`, `@type {T}`, `@throws {T}`… and `@see Name`. The compiler binds these like the
 * code's own names (a rename changes them), so they are references: `{ name, index }`, and `of`
 * for a member of the type named before it.
 */
function docRefs(source) {
    if (!source.includes('/**')) return [];
    const out = [];
    for (let base = source.indexOf('/**'), end; base >= 0; base = source.indexOf('/**', end)) {
        if (source[base + 3] === '/') { end = base + 4; continue; } // an empty comment
        end = source.indexOf('*/', base + 3) + 2;
        if (end < 2) break;                                         // `"src/**"`, and no comment ends after it
        const text = source.slice(base, end);
        if (!text.includes('@')) continue;
        const named = (m, lead, link) => {
            const at = base + m.index + m[0].indexOf(m[1], lead);
            out.push({ name: m[1], index: at, link: !!link && !m[2] }); // (`{@link send}`: also a member of the class around it)
            if (m[2]) out.push({ name: m[2], index: at + m[1].length + 1, of: m[1] });
        };
        for (const m of text.matchAll(/\{@link(?:code|plain)?\s+([A-Za-z_$][\w$]*)(?:[#.]([A-Za-z_$][\w$]*))?/g)) named(m, 6, true);
        for (const m of text.matchAll(/@see\s+([A-Z][\w$]*)(?:[#.]([A-Za-z_$][\w$]*))?(?![\w$:/])/g)) named(m, 4);
        for (const m of text.matchAll(/@(?:param|arg|argument|returns?|type|throws|exception|typedef|property|prop|extends|augments|implements|yields?)\s*\{([^{}\n]*(?:\{[^{}\n]*\}[^{}\n]*)*)\}/g)) {
            const start = base + m.index + m[0].indexOf('{') + 1;
            for (const id of m[1].matchAll(/(?<![\w$.'"@])[A-Za-z_$][\w$]*(?![\w$'"]|\s*\??:)/g)) if (!DOC_NOISE.has(id[0])) out.push({ name: id[0], index: start + id.index });
        }
    }
    return out;
}

/**
 * The constraint (or default) of the type parameter `name` in scope at `node`: of the function, the
 * class or the interface around it that declares it. null when it has neither, or is no parameter.
 */
function typeParamBound(node, name) {
    for (let n = node; n; n = n.parent) {
        const tps = n.childForFieldName?.('type_parameters');
        if (!tps) continue;
        for (const p of tps.namedChildren) {
            if (p.childForFieldName('name')?.text !== name) continue;
            const c = p.childForFieldName('constraint'), d = p.childForFieldName('value');
            const text = (c?.namedChildren[0] ?? c)?.text ?? (d?.namedChildren[0] ?? d)?.text ?? null;
            return text ? text.replace(/^extends\s+/, '').replace(/^=\s*/, '') : null;
        }
    }
    return null;
}

/**
 * A constructor parameter that declares a field (`constructor(private readonly nsp: Namespace)`) is
 * the field: each use of the parameter in the constructor, and its `@param` line, refers to it
 * (the compiler renames them together). `{ name, index, self: true, call? }` for each such use; a
 * name the body declares again is left alone.
 */
function parameterPropertyRefs(root) {
    const out = [];
    for (const ctor of root.descendantsOfType('method_definition')) {
        if (ctor.childForFieldName('name')?.text !== 'constructor') continue;
        const params = ctor.childForFieldName('parameters'), body = ctor.childForFieldName('body');
        if (!params || !body) continue;
        const own = new Map(); // name → the identifier that declares it
        for (const p of params.namedChildren) {
            if (p.type !== 'required_parameter' && p.type !== 'optional_parameter') continue;
            const pat = p.childForFieldName('pattern');
            if (pat?.type === 'identifier' && p.children.some(c => c.type === 'accessibility_modifier' || c.type === 'override_modifier' || c.type === 'readonly')) own.set(pat.text, pat);
        }
        if (!own.size) continue;
        // declared again in the body (a local, a parameter of an inner function): not the field there, so not read at all
        const again = (n) => { for (const x of [n, ...n.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])]) if (own.has(x.text) && (x.type === 'identifier' || x.type === 'shorthand_property_identifier_pattern')) own.delete(x.text); };
        for (const d of body.descendantsOfType(['variable_declarator', 'required_parameter', 'optional_parameter', 'catch_clause', 'function_declaration', 'generator_function_declaration',
            'function_expression', 'function', 'generator_function', 'class_declaration', 'abstract_class_declaration', 'class', 'enum_declaration', 'arrow_function', 'for_in_statement'])) {
            const n = d.type === 'catch_clause' || d.type === 'arrow_function' ? d.childForFieldName('parameter')
                : d.type === 'for_in_statement' ? d.childForFieldName('left')
                : d.childForFieldName('name') ?? d.childForFieldName('pattern');
            if (n) again(n);
        }
        if (!own.size) continue;
        const declared = new Set([...own.values()].map(n => n.startIndex));
        for (const n of [...params.descendantsOfType('identifier'), ...body.descendantsOfType(['identifier', 'shorthand_property_identifier'])]) {
            if (!own.has(n.text) || declared.has(n.startIndex)) continue;
            const call = n.parent?.type === 'call_expression' && n.parent.childForFieldName('function')?.startIndex === n.startIndex;
            out.push({ name: n.text, index: n.startIndex, self: true, call });
        }
        // `@param nsp …` of the doc comment before it
        let doc = ctor.previousNamedSibling;
        while (doc && doc.type === 'decorator') doc = doc.previousNamedSibling;
        if (doc?.type === 'comment' && doc.text.startsWith('/**')) {
            for (const m of doc.text.matchAll(/@param\s+(?:\{[^{}\n]*(?:\{[^{}\n]*\}[^{}\n]*)*\}\s*)?\[?([A-Za-z_$][\w$]*)/g)) {
                if (own.has(m[1])) out.push({ name: m[1], index: doc.startIndex + m.index + m[0].length - m[1].length, self: true });
            }
        }
    }
    return out;
}

function makeSpec(id, grammar, extensions, { ts, jsx }) {
    return {
        id,
        grammar,
        extensions,
        family: 'ecma',
        query: [
            DEFS_COMMON, ts ? DEFS_TS : DEFS_JS,
            REFS_COMMON, ts ? REFS_TS : REFS_JS, jsx ? REFS_JSX : ts ? '(type_assertion (identifier) @name) @ref.value\n' : '',
            IMPORTS_COMMON, BINDINGS_COMMON, ts ? BINDINGS_TS : BINDINGS_JS, LOCALS_COMMON, ts ? LOCALS_TS : LOCALS_JS,
        ].join('\n'),
        localRange,
        functionScoped,
        names: (around, field) => NAMING[around] === true || (field && NAMING[around] === field),
        implicitThis: false,
        docRefs,
        ...(ts ? { implicitFieldRefs: parameterPropertyRefs } : {}),
        // `Adapter.prototype`: a value of the class, for what is read from it or patched on it
        receiverDescriptor(node) {
            // `Options['name']`: a member of a value of the type, not of the class named as a value
            if (node.type === 'type_identifier' && node.parent?.type === 'lookup_type') return 'as ' + node.text;
            if (node.type !== 'member_expression' || node.childForFieldName('property')?.text !== 'prototype') return undefined;
            const o = node.childForFieldName('object');
            return o?.type === 'identifier' && /^[A-Z]/.test(o.text) ? 'new ' + o.text : undefined;
        },
        literalContext,
        literalKeys,
        inlineParam,
        aliasUnion,
        ...(ts ? {
            aliasValue: (node) => (node.type === 'type_alias_declaration' ? node.childForFieldName('value') : null),
            // `{ a: A }[]`, `Array<{ a: A }>`, `Record<string, { a: A }>`: a collection of values whose type is written in place
            inPlaceElements: (type) => (/^(?:readonly\s+)?\{[^]*\}\s*\[\]$|^(?:Array|ReadonlyArray|Set)<\s*\{[^]*\}\s*>$/.test(type) ? '[]' : /^(?:Map|ReadonlyMap|Record)<[^,{}]+,\s*\{[^]*\}\s*>$/.test(type) ? '{}' : null),
            unionTypes: /^(?:['"`\d-]|(?:true|false)$)/, // `A | B` in a type; an alternative that is a value (`'auto'`) is no type
            typedCallbacks: true,
        } : {}),
        valueOperators: { '||': ['left', 'right'], '??': ['left', 'right'], '&&': ['right'] },
        callbackElements: CALLBACK_ELEMENTS,
        patternKeys,
        entriesOf,
        implicitBases: aliasBases,
        selfNames: ['this'],
        externalReceivers: EXTERNAL_RECEIVERS,
        wellKnown: (name, from) => from == null || PLATFORM.test(from),
        builtinCalls: BUILTIN_CALLS,
        transparentTypes: TRANSPARENT_TYPES,
        intersectionTypes: true, // `A & B`: the members of both
        typePaths: true,         // `http.Server`: the module or the namespace says which Server
        memberTypes: true,       // `App['scene']`: what the scene of an App is
        typeArguments: true,     // a member typed by a type parameter of its class: the argument a subclass passes, or the bound
        ...(ts ? { typeParamBound, boundsWhereDeclared: true } : {}), // a value typed by a type parameter where it is declared: its constraint
        elementTypes: ELEMENT_TYPES,
        isPrimitiveType: (t) => PRIMITIVE_TYPES.has(t),
        elementMethods: new Set(['at', 'find', 'findLast', 'pop', 'shift']),
        sameElements: new Set(['values', 'filter', 'slice', 'sort', 'reverse', 'concat', 'splice', 'toSorted', 'toReversed', 'toSpliced', 'with', 'fill']),
        mapTypes: new Set(['Map', 'ReadonlyMap', 'WeakMap', 'Record']),
        mapMethods: new Set(['get']),
        mapValueMethods: new Set(['values']),
        cleanType: (t) => t.replace(/^extends\s+/, ''),
        testFile: TEST_FILE_RE,
        commentTypes: ['comment'],
        containerKinds: new Set(['class', 'interface', 'module', 'enum', 'function', 'method']),
        parseImport: parseImportNode,
        collectionSource,
        filterDef: (d) => (d.kind !== 'variable' || (!isRequireBinding(d.node) && (!isAmbient(d.node) || CONSTANT_NAME.test(d.nameNode.text))))
            && !isHeldClass(d.node), // named by its holder
        // `export default class extends Base {…}` is a class (its methods' `this`), not a function
        refineKind: (kind, d) => (d.node.type === 'export_statement' && (d.nameNode.type === 'class' || d.nameNode.type === 'class_declaration') ? 'class' : kind),
        normalizeName: (name, d, relPath) => {
            if (d.node.type === 'export_statement') {
                // default export → its own name, else named after its file (what importers call it)
                d.isDefault = true;
                const inner = d.nameNode;
                let own = inner.childForFieldName?.('name')?.text;
                if (!own && inner.type === 'binary_expression') own = inner.childForFieldName('right')?.childForFieldName?.('name')?.text;
                return own || fileStem(relPath);
            }
            if (isAnonymousClass(d.node)) return anonymousClassName(d.node, relPath);
            return name;
        },
        holderName: (d) => (isHeldClass(d.node) && d.node.childForFieldName('name') && (d.node.parent.childForFieldName('name') ?? d.node.parent.childForFieldName('property'))?.text) || null,
        parseRequire,
        isModuleLevel,
        inheritedFields: (sig) => /\bextends\b/.test(sig ?? ''),
        blockDefinitions: true, // a function or a class is seen in the block it is declared in
        classValues: true,
        globalNames: (name) => CONSTANT_NAME.test(name) && !/^(JSON|URL|CSS)$/.test(name),
        isExported,
        visibility,
        bodyField: 'body',
    };
}

export const javascript = makeSpec('javascript', 'javascript', ['.js', '.jsx', '.mjs', '.cjs'], { ts: false, jsx: true });
export const typescript = makeSpec('typescript', 'typescript', ['.ts', '.mts', '.cts'], { ts: true, jsx: false });
export const tsx = makeSpec('tsx', 'tsx', ['.tsx'], { ts: true, jsx: true });

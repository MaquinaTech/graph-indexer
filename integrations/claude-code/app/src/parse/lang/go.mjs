/** Go extraction spec. Methods are qualified by their receiver type (Engine.Run). */

const RECV_TYPE = `[(type_identifier) @owner (pointer_type (type_identifier) @owner) (generic_type type: (type_identifier) @owner) (pointer_type (generic_type type: (type_identifier) @owner))]`;
// a whole (single) type; normalizeType reduces it to what member lookup needs (`[]*pkg.T` → T[])
const TYPE_HEAD = `[(type_identifier) (pointer_type) (qualified_type) (generic_type) (slice_type) (array_type) (map_type) (channel_type)] @type`;

const QUERY = `
(function_declaration name: (identifier) @name result: ${TYPE_HEAD}) @def.function
(function_declaration name: (identifier) @name result: (parameter_list . (parameter_declaration type: ${TYPE_HEAD}))) @def.function
(function_declaration name: (identifier) @name) @def.function
(method_declaration receiver: (parameter_list (parameter_declaration type: ${RECV_TYPE})) name: (field_identifier) @name result: ${TYPE_HEAD}) @def.method
(method_declaration receiver: (parameter_list (parameter_declaration type: ${RECV_TYPE})) name: (field_identifier) @name result: (parameter_list . (parameter_declaration type: ${TYPE_HEAD}))) @def.method
(method_declaration receiver: (parameter_list (parameter_declaration type: ${RECV_TYPE})) name: (field_identifier) @name) @def.method
(type_spec name: (type_identifier) @name type: (struct_type)) @def.struct
(type_spec name: (type_identifier) @name type: (interface_type)) @def.interface
(type_spec name: (type_identifier) @name type: [(map_type) (slice_type) (array_type)] @type) @def.type
(type_spec name: (type_identifier) @name type: [(type_identifier) (qualified_type) (function_type) (map_type) (slice_type) (array_type) (pointer_type) (generic_type) (channel_type)]) @def.type
(type_alias name: (type_identifier) @name type: ${TYPE_HEAD}) @def.type
(type_alias name: (type_identifier) @name) @def.type
(method_elem name: (field_identifier) @name result: ${TYPE_HEAD}) @def.method
(method_elem name: (field_identifier) @name result: (parameter_list . (parameter_declaration type: ${TYPE_HEAD}))) @def.method
(method_elem name: (field_identifier) @name) @def.method
(field_declaration name: (field_identifier) @name type: ${TYPE_HEAD}) @def.field
(field_declaration name: (field_identifier) @name) @def.field
(const_spec (identifier) @name type: ${TYPE_HEAD}) @def.constant
(const_spec (identifier) @name) @def.constant
(var_spec name: (identifier) @name type: ${TYPE_HEAD}) @def.variable
(var_spec name: (identifier) @name) @def.variable

(call_expression function: (identifier) @name) @ref.call
(call_expression function: (selector_expression operand: (_) @recv field: (field_identifier) @name)) @ref.call
(call_expression function: (index_expression operand: (identifier) @name)) @ref.call
(call_expression function: (index_expression operand: (selector_expression operand: (_) @recv field: (field_identifier) @name))) @ref.call
(type_conversion_expression type: (generic_type type: (type_identifier) @name)) @ref.call
(type_conversion_expression type: (generic_type type: (qualified_type package: (package_identifier) @recv name: (type_identifier) @name))) @ref.call
(type_identifier) @name @ref.type
(qualified_type package: (package_identifier) @recv name: (type_identifier) @name) @ref.type
(composite_literal type: (type_identifier) @name) @ref.new
(call_expression function: (parenthesized_expression (unary_expression operand: (identifier) @name))) @ref.type
(call_expression function: (parenthesized_expression (unary_expression operand: (selector_expression operand: (identifier) @recv field: (field_identifier) @name)))) @ref.type
(composite_literal type: (qualified_type package: (package_identifier) @recv name: (type_identifier) @name)) @ref.new
(field_declaration_list (field_declaration !name type: [(type_identifier) @name (pointer_type (type_identifier) @name)])) @ref.inherit
(field_declaration_list (field_declaration !name type: [(qualified_type package: (package_identifier) @recv name: (type_identifier) @name) (pointer_type (qualified_type package: (package_identifier) @recv name: (type_identifier) @name))])) @ref.inherit
(interface_type (type_elem (type_identifier) @name)) @ref.inherit
(interface_type (type_elem (qualified_type package: (package_identifier) @recv name: (type_identifier) @name))) @ref.inherit
(argument_list (identifier) @name) @ref.value
(argument_list (selector_expression operand: (identifier) @recv field: (field_identifier) @name)) @ref.value
(keyed_element (literal_element) (literal_element (identifier) @name)) @ref.value
(composite_literal type: [(map_type) (slice_type) (array_type)] body: (literal_value (keyed_element . (literal_element (identifier) @name)))) @ref.value
(composite_literal type: [(type_identifier) (qualified_type) (generic_type) (struct_type)] body: (literal_value (keyed_element . (literal_element (identifier) @name)))) @recv @ref.read
; the elements of a collection leave their type out: []Entry{{Level: 1}}, map[string]*Entry{"a": {Level: 1}}
(composite_literal type: [(slice_type element: (_) @recv) (array_type element: (_) @recv) (implicit_length_array_type element: (_) @recv) (map_type value: (_) @recv) (type_identifier) @recv.elem (qualified_type) @recv.elem] body: (literal_value [(literal_element (literal_value (keyed_element . (literal_element (identifier) @name)))) (keyed_element value: (literal_element (literal_value (keyed_element . (literal_element (identifier) @name)))))])) @ref.read
(selector_expression operand: (_) @recv field: (field_identifier) @name) @ref.read

(func_literal) @scope
(block) @scope.block
(for_statement) @scope.block
(if_statement) @scope.block
(expression_switch_statement) @scope.block
(type_switch_statement) @scope.block
(select_statement) @scope.block
(expression_case) @scope.block
(type_case) @scope.block
(communication_case) @scope.block
(default_case) @scope.block
(return_statement (expression_list . (_) @ret))
(import_spec) @import

(short_var_declaration left: (expression_list . (identifier) @bind.name) right: (expression_list . (composite_literal type: (type_identifier) @bind.new))) @bind
(short_var_declaration left: (expression_list . (identifier) @bind.name) right: (expression_list . (unary_expression operand: (composite_literal type: (type_identifier) @bind.new)))) @bind
(short_var_declaration left: (expression_list . (identifier) @bind.name) right: (expression_list . (_) @bind.expr)) @bind
(short_var_declaration left: (expression_list . (_) . (_)) @bind.tuple) @bind
(var_spec name: (identifier) @bind.name value: (expression_list . (_) @bind.expr)) @bind
(for_statement (range_clause left: (expression_list . (_) . (identifier) @bind.name) right: (_) @bind.elem)) @bind
; table-driven tests: values of a struct type written in place, and the loop over a table of them
(for_statement (range_clause left: (expression_list . (_) . (identifier) @bind.name) right: (composite_literal type: [(slice_type element: (struct_type) @bind.inline) (array_type element: (struct_type) @bind.inline) (map_type value: (struct_type) @bind.inline)]))) @bind
(short_var_declaration left: (expression_list . (identifier) @bind.name) right: (expression_list . (composite_literal type: [(slice_type element: (struct_type) @bind.inlineElem) (array_type element: (struct_type) @bind.inlineElem) (map_type value: (struct_type) @bind.inlineElem)]))) @bind
(var_spec name: (identifier) @bind.name value: (expression_list . (composite_literal type: [(slice_type element: (struct_type) @bind.inlineElem) (array_type element: (struct_type) @bind.inlineElem) (map_type value: (struct_type) @bind.inlineElem)]))) @bind
(var_spec name: (identifier) @bind.name type: [(slice_type element: (struct_type) @bind.inlineElem) (array_type element: (struct_type) @bind.inlineElem) (map_type value: (struct_type) @bind.inlineElem)]) @bind
(short_var_declaration left: (expression_list . (identifier) @bind.name) right: (expression_list . (composite_literal type: (struct_type) @bind.inline))) @bind
(var_spec name: (identifier) @bind.name type: [(struct_type) @bind.inline (pointer_type (struct_type) @bind.inline)]) @bind
(var_spec name: (identifier) @bind.name type: ${TYPE_HEAD.replaceAll('@type', '@bind.type')}) @bind
(parameter_declaration name: (identifier) @bind.name type: ${TYPE_HEAD.replaceAll('@type', '@bind.type')}) @bind
; a function value: calling it gives what its type says (see funcResults)
(parameter_declaration name: (identifier) @bind.name type: (function_type) @bind.type) @bind
(var_spec name: (identifier) @bind.name type: (function_type) @bind.type) @bind
(variadic_parameter_declaration name: (identifier) @bind.name type: (_) @bind.type) @bind

(parameter_declaration name: (identifier) @local)
(variadic_parameter_declaration name: (identifier) @local)
(short_var_declaration left: (expression_list (identifier) @local))
(var_spec name: (identifier) @local)
(const_spec name: (identifier) @local)
(range_clause left: (expression_list (identifier) @local))
(receive_statement left: (expression_list (identifier) @local))
(type_switch_statement alias: (expression_list (identifier) @local))
`;

/** Where the name that `node` declares holds: true for the whole function (a parameter), else from the end of its declaration on; false when it declares none (`for i = range`, the parameters of a function type). */
function localRange(node) {
    let p = node.parent;
    if (p?.type === 'expression_list') p = p.parent;
    switch (p?.type) {
        case 'parameter_declaration': case 'variadic_parameter_declaration': return p.parent?.parent?.type !== 'function_type' && p.parent?.parent?.type !== 'method_elem';
        case 'range_clause': case 'receive_statement': return p.children.some(c => c.type === ':=') && [p.endIndex, Infinity];
        case 'type_switch_statement': return [p.childForFieldName('value').endIndex, Infinity];
        default: return [p.endIndex, Infinity];
    }
}

// where an identifier names something without using it (the node around it)
const NAMING = new Set(['function_declaration', 'type_parameter_declaration', 'package_clause', 'import_spec', 'parameter_declaration', 'variadic_parameter_declaration']);
/** (The key of a literal whose type is not written there, `[]T{{Name: x}}`, is a field: read, where the type is, by the query above.) */
const names = (around, field, node, imported) => NAMING.has(around) || node.text === '_' || (around === 'literal_element' && node.parent.nextSibling?.type === ':')
    || (around === 'selector_expression' && imported.has(node.text));

const BUILTIN_CALLS = new Set(['make', 'new', 'len', 'cap', 'append', 'copy', 'delete', 'panic', 'recover', 'print',
    'println', 'close', 'complex', 'real', 'imag', 'min', 'max', 'clear', 'string', 'int', 'int64', 'int32', 'uint',
    'uint64', 'uint32', 'float64', 'float32', 'byte', 'rune', 'bool', 'error', 'uintptr']);
const PRIMITIVES = new Set(['string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32',
    'uint64', 'uintptr', 'float32', 'float64', 'complex64', 'complex128', 'byte', 'rune', 'bool', 'error', 'any',
    'interface', 'map', 'chan', 'func']);

function splitTop(s) {
    const out = [];
    let depth = 0, cur = '';
    for (const ch of s) {
        if ('([{'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth--;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}
function closeParen(s, open) {
    for (let i = open, depth = 0; i < s.length; i++) {
        if (s[i] === '(') depth++;
        else if (s[i] === ')' && --depth === 0) return i;
    }
    return -1;
}
const KEYWORD_TYPES = new Set(['chan', 'func', 'map', 'struct', 'interface']);
/** The types of a parameter or result list, names dropped (`a, b string` is two strings). */
function listTypes(text) {
    const entries = splitTop(text);
    const named = entries.some(e => { const m = /^([A-Za-z_]\w*)\s+\S/.exec(e); return m && !KEYWORD_TYPES.has(m[1]); });
    if (!named) return entries;
    const out = [];
    let type = null;
    for (let i = entries.length - 1; i >= 0; i--) {
        const m = /^[A-Za-z_]\w*\s+(.+)$/s.exec(entries[i]);
        if (m) type = m[1];
        out.unshift(type);
    }
    return out;
}
/** A type reduced to what tells two signatures apart without type checking: `*pkg.T` → T. */
function typeHead(t) {
    let s = (t ?? '').trim();
    for (let prev; prev !== s;) { prev = s; s = s.replace(/^(?:\*|\.\.\.|\[\d*\]|<-\s*|chan\s+)/, '').trim(); }
    if (/^map\s*\[/.test(s)) return 'map';
    if (/^func\b/.test(s)) return 'func';
    if (/^(struct|interface)\s*\{/.test(s)) return s.startsWith('struct') ? 'struct' : 'interface';
    s = s.replace(/\[.*$/s, '');
    return s.split('.').pop();
}
/**
 * The shape of a method's signature, for telling whether a type's method satisfies an interface's:
 * parameter and result types reduced to their heads (`ServeHTTP(http.ResponseWriter, *http.Request)
 * error` → `ResponseWriter,Request->error`). Null when the signature cannot be read.
 */
function methodShape(sig, name) {
    const p = signatureTypes(sig, name);
    return p ? p.params.map(typeHead).join(',') + '->' + p.results.map(typeHead).join(',') : null;
}
/**
 * The interfaces of Go's standard library that code embeds and implements by name (`interface {
 * io.Writer; Sync() error }`, `struct { io.Reader }`), by import path: their methods as declared
 * there. An interface that embeds one has these methods too, so a type lacking them does not
 * implement it, and a type is not asked for less than the interface asks. `+` names the
 * interfaces one is made of; a method written without a signature matches any. The last ones are
 * no interfaces but the structs embedded most often, whose few methods are then known too.
 */
const STD_INTERFACES = {
    'error': ['Error() string'],
    'io.Reader': ['Read(p []byte) (n int, err error)'],
    'io.Writer': ['Write(p []byte) (n int, err error)'],
    'io.Closer': ['Close() error'],
    'io.Seeker': ['Seek(offset int64, whence int) (int64, error)'],
    'io.ReaderAt': ['ReadAt(p []byte, off int64) (n int, err error)'],
    'io.WriterAt': ['WriteAt(p []byte, off int64) (n int, err error)'],
    'io.ByteReader': ['ReadByte() (byte, error)'],
    'io.ByteScanner': ['+io.ByteReader', 'UnreadByte() error'],
    'io.ByteWriter': ['WriteByte(c byte) error'],
    'io.RuneReader': ['ReadRune() (r rune, size int, err error)'],
    'io.RuneScanner': ['+io.RuneReader', 'UnreadRune() error'],
    'io.StringWriter': ['WriteString(s string) (n int, err error)'],
    'io.ReaderFrom': ['ReadFrom(r Reader) (n int64, err error)'],
    'io.WriterTo': ['WriteTo(w Writer) (n int64, err error)'],
    'io.ReadCloser': ['+io.Reader', '+io.Closer'],
    'io.WriteCloser': ['+io.Writer', '+io.Closer'],
    'io.ReadWriter': ['+io.Reader', '+io.Writer'],
    'io.ReadWriteCloser': ['+io.Reader', '+io.Writer', '+io.Closer'],
    'io.ReadSeeker': ['+io.Reader', '+io.Seeker'],
    'io.ReadSeekCloser': ['+io.Reader', '+io.Seeker', '+io.Closer'],
    'io.WriteSeeker': ['+io.Writer', '+io.Seeker'],
    'io.ReadWriteSeeker': ['+io.Reader', '+io.Writer', '+io.Seeker'],
    'fmt.Stringer': ['String() string'],
    'fmt.GoStringer': ['GoString() string'],
    'fmt.Formatter': ['Format(f State, verb rune)'],
    'fmt.Scanner': ['Scan(state ScanState, verb rune) error'],
    'sort.Interface': ['Len() int', 'Less(i, j int) bool', 'Swap(i, j int)'],
    'sync.Locker': ['Lock()', 'Unlock()'],
    'flag.Value': ['String() string', 'Set(s string) error'],
    'hash.Hash': ['+io.Writer', 'Sum(b []byte) []byte', 'Reset()', 'Size() int', 'BlockSize() int'],
    'context.Context': ['Deadline() (deadline time.Time, ok bool)', 'Done() <-chan struct{}', 'Err() error', 'Value'],
    'encoding.TextMarshaler': ['MarshalText() (text []byte, err error)'],
    'encoding.TextUnmarshaler': ['UnmarshalText(text []byte) error'],
    'encoding.BinaryMarshaler': ['MarshalBinary() (data []byte, err error)'],
    'encoding.BinaryUnmarshaler': ['UnmarshalBinary(data []byte) error'],
    'encoding/json.Marshaler': ['MarshalJSON() ([]byte, error)'],
    'encoding/json.Unmarshaler': ['UnmarshalJSON(b []byte) error'],
    'database/sql.Scanner': ['Scan'],
    'database/sql/driver.Valuer': ['Value() (Value, error)'],
    'net/http.Handler': ['ServeHTTP(w ResponseWriter, r *Request)'],
    'net/http.ResponseWriter': ['Header() Header', 'Write(b []byte) (int, error)', 'WriteHeader(statusCode int)'],
    'net/http.Flusher': ['Flush()'],
    'net/http.Hijacker': ['Hijack() (net.Conn, *bufio.ReadWriter, error)'],
    'net/http.Pusher': ['Push(target string, opts *PushOptions) error'],
    'net/http.CloseNotifier': ['CloseNotify() <-chan bool'],
    'net/http.RoundTripper': ['RoundTrip(r *Request) (*Response, error)'],
    'net.Addr': ['Network() string', 'String() string'],
    'net.Conn': ['+io.Reader', '+io.Writer', '+io.Closer', 'LocalAddr() Addr', 'RemoteAddr() Addr', 'SetDeadline(t time.Time) error', 'SetReadDeadline(t time.Time) error', 'SetWriteDeadline(t time.Time) error'],
    'net.Listener': ['Accept() (Conn, error)', 'Close() error', 'Addr() Addr'],
    'net.Error': ['+error', 'Timeout() bool', 'Temporary() bool'],
    'io/fs.FS': ['Open(name string) (File, error)'],
    'io/fs.File': ['Stat() (FileInfo, error)', 'Read(p []byte) (int, error)', 'Close() error'],
    'io/fs.FileInfo': ['Name() string', 'Size() int64', 'Mode() FileMode', 'ModTime() time.Time', 'IsDir() bool', 'Sys'],
    'io/fs.DirEntry': ['Name() string', 'IsDir() bool', 'Type() FileMode', 'Info() (FileInfo, error)'],
    'sync.Mutex': ['+sync.Locker', 'TryLock() bool'],
    'sync.RWMutex': ['+sync.Mutex', 'RLock()', 'RUnlock()', 'TryRLock() bool', 'RLocker() Locker'],
    'sync.Once': ['Do(f func())'],
    'sync.WaitGroup': ['Add(delta int)', 'Done()', 'Wait()', 'Go(f func())'],
};
const stdMemo = new Map();
/** The methods (name → shape, null = any) of a standard interface named with its import path (`io.Writer`, `net/http.Handler`); null when it is not one of them. */
function stdInterface(key, depth = 0) {
    if (stdMemo.has(key)) return stdMemo.get(key);
    const decl = Object.hasOwn(STD_INTERFACES, key) ? STD_INTERFACES[key] : null;
    if (!decl || depth > 4) return null;
    const out = new Map();
    for (const d of decl) {
        if (d.startsWith('+')) { for (const [n, sh] of stdInterface(d.slice(1), depth + 1) ?? []) if (!out.has(n)) out.set(n, sh); continue; }
        const name = /^\w+/.exec(d)[0];
        out.set(name, d === name ? null : methodShape(d, name));
    }
    stdMemo.set(key, out);
    return out;
}

/** The interfaces among them, with their methods (not `error`, which every call of `err.Error()` goes through). */
const stdInterfaces = () => Object.keys(STD_INTERFACES).filter(k => k !== 'error' && !k.startsWith('sync.') || k === 'sync.Locker').map(k => [k, stdInterface(k)]);

/** The parameter and result types of a function's signature text, as written; null when it cannot be read. */
function signatureTypes(sig, name) {
    if (!sig) return null;
    const m = new RegExp(`(?:^|[\\s)])${name}\\s*(?:\\[[^\\]]*\\]\\s*)?\\(`).exec(sig);
    if (!m) return null;
    const open = m.index + m[0].length - 1, close = closeParen(sig, open);
    if (close < 0) return null;
    const params = listTypes(sig.slice(open + 1, close));
    let rest = sig.slice(close + 1).replace(/\{\s*$/, '').trim();
    let results;
    if (rest.startsWith('(')) {
        const end = closeParen(rest, 0);
        if (end < 0) return null;
        results = listTypes(rest.slice(1, end));
    } else results = rest ? [rest] : [];
    return { params, results };
}
/** The first type of a result list written `(T, error)`, `(n int, err error)`, `(a, b T)`; other text as it is. An array (`[4]T`) is a collection like a slice. */
function firstResult(t) {
    const s = t.trim();
    const one = !s.startsWith('(') || closeParen(s, 0) !== s.length - 1 ? t : listTypes(s.slice(1, -1))[0] ?? t;
    return one.replace(/(?<!\w)\[[\w.+*-]+\](?=[\w*[(])/g, '[]');
}

function parseImport(node) {
    const pathNode = node.childForFieldName('path');
    if (!pathNode) return [];
    const source = pathNode.text.replace(/^["`]|["`]$/g, '');
    const alias = node.childForFieldName('name')?.text;
    // the package is named after the last path element, but not a major version: `…/caddy/v2` is
    // package caddy, `gopkg.in/yaml.v3` package yaml, `github.com/nats-io/nats.go` package nats
    const parts = source.split('/');
    const last = /^v\d+$/.test(parts[parts.length - 1]) && parts.length > 1 ? parts[parts.length - 2] : parts[parts.length - 1];
    const local = alias && alias !== '_' && alias !== '.' ? alias : (alias === '.' ? null : last.replace(/\.v\d+$/, '').replace(/\.go$/, '').replace(/^go-|-go$/g, ''));
    return [{ source, imported: '*', local, wildcard: alias === '.' }];
}

function isModuleLevel(node) {
    // var_spec → var_declaration → source_file (or var_spec_list in between)
    let p = node.parent;
    if (p?.type === 'var_spec_list') p = p.parent;
    return p?.type === 'var_declaration' ? p.parent?.type === 'source_file' : p?.type === 'const_declaration' ? p.parent?.type === 'source_file' : true;
}

function docOf(defNode) {
    // type_spec lives inside a type_declaration; comments sit above the declaration
    return null;
}

function fileInfo(root, source) {
    const pkg = root.namedChildren.find(c => c.type === 'package_clause');
    return { package: pkg?.namedChildren[0]?.text ?? null, buildOff: excludedByDefault(source ?? '') };
}

// tags the toolchain sets by itself, whose value depends on where the code is built: not decided here
const PLATFORM_TAGS = new Set(['aix', 'android', 'darwin', 'dragonfly', 'freebsd', 'hurd', 'illumos', 'ios', 'js', 'linux', 'nacl',
    'netbsd', 'openbsd', 'plan9', 'solaris', 'wasip1', 'windows', 'zos', 'unix',
    '386', 'amd64', 'amd64p32', 'arm', 'armbe', 'arm64', 'arm64be', 'loong64', 'mips', 'mipsle', 'mips64', 'mips64le', 'mips64p32',
    'mips64p32le', 'ppc', 'ppc64', 'ppc64le', 'riscv', 'riscv64', 's390', 's390x', 'sparc', 'sparc64', 'wasm',
    'cgo', 'gc', 'gccgo', 'race', 'msan', 'asan', 'boringcrypto']);
const blankBlockComments = (text) => (text.includes('/*') ? text.replace(/\/\*[^]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')) : text);
/**
 * Is the file left out of a build that sets no tag of its own (`//go:build go_json`, `//go:build
 * ignore`)? Of several declarations of one name in a package, each under its own constraint, the
 * one such a build compiles is the one a reader means. Platform tags are left undecided: a file for
 * another system is not said to be out.
 */
function excludedByDefault(source) {
    const head = blankBlockComments(source.slice(0, source.search(/^package\b/m) >>> 0));
    let expr = /^\/\/go:build[ \t]+(.+)$/m.exec(head)?.[1];
    // the older form, read when it stands alone: lines are and-ed, the options of a line or-ed, the terms of an option and-ed
    expr ??= [...head.matchAll(/^\/\/[ \t]*\+build[ \t]+(.+)$/gm)]
        .map(l => '(' + l[1].trim().split(/\s+/).map(o => '(' + o.split(',').join('&&') + ')').join('||') + ')').join('&&') || null;
    if (!expr) return false;
    const toks = expr.match(/&&|\|\||[!()]|[\w.]+/g) ?? [];
    let i = 0;
    // true / false / null (depends on the platform)
    const atom = () => {
        const t = toks[i++];
        if (t === '!') { const v = atom(); return v == null ? null : !v; }
        if (t === '(') { const v = or(); i++; return v; }
        if (t == null) return null;
        return PLATFORM_TAGS.has(t) ? null : /^go1\.\d+$/.test(t);
    };
    const and = () => { let v = atom(); while (toks[i] === '&&') { i++; const w = atom(); v = v === false || w === false ? false : v == null || w == null ? null : true; } return v; };
    const or = () => { let v = and(); while (toks[i] === '||') { i++; const w = and(); v = v === true || w === true ? true : v == null || w == null ? null : false; } return v; };
    return or() === false;
}

/** The type of field `key` in the text of a struct type written in place (`struct { a, b T; c *U \`tag\` }`). */
function structFieldType(text, key) {
    const open = text.indexOf('{'), close = text.lastIndexOf('}');
    if (open < 0 || close < open) return null;
    for (const line of text.slice(open + 1, close).split(/[\n;]/)) {
        const decl = line.replace(/\/\/.*$/, '').replace(/`[^`]*`\s*$/, '').replace(/"[^"]*"\s*$/, '').trim();
        const m = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+(\S.*)$/.exec(decl);
        if (m && m[1].split(',').some(n => n.trim() === key)) return m[2].trim();
    }
    return null;
}

/**
 * The packages `externalReceivers` stands for, by the name a file uses them under: the standard
 * library's, and testify's two. A file that imports another package under one of these names
 * (`"github.com/go-git/go-git/v6/utils/ioutil"`, the module's own `internal/sync`) means that
 * package: its calls are kept, for the index to bind in the module or hold as external.
 */
const WELL_KNOWN_IMPORTS = {
    fmt: ['fmt'], os: ['os'], strings: ['strings'], strconv: ['strconv'], errors: ['errors'], io: ['io'], bytes: ['bytes'],
    sync: ['sync'], time: ['time'], context: ['context'], log: ['log'], math: ['math'], sort: ['sort'], regexp: ['regexp'],
    filepath: ['path/filepath'], reflect: ['reflect'], atomic: ['sync/atomic'], bufio: ['bufio'], unicode: ['unicode'],
    utf8: ['unicode/utf8'], json: ['encoding/json'], xml: ['encoding/xml'], hex: ['encoding/hex'], base64: ['encoding/base64'],
    rand: ['math/rand', 'math/rand/v2', 'crypto/rand'], runtime: ['runtime'], testing: ['testing'], ioutil: ['io/ioutil'],
    url: ['net/url'], unsafe: ['unsafe'],
    assert: ['github.com/stretchr/testify/assert'], require: ['github.com/stretchr/testify/require'],
};
const IMPORT_SPEC = /^[ \t]*(?:import[ \t]+)?(?:([\w.]+)[ \t]+)?"([^"\n]+)"[ \t]*(?:\/\/[^\n]*)?$/gm;
function specForSource(source) {
    // imports come before every other declaration
    // (a cgo preamble is a comment: `const char* name` in it is not one)
    const cut = source.search(/^(?:func|type|var|const)\b/m);
    let head = cut < 0 ? source : source.slice(0, cut);
    if (cut >= 0 && head.lastIndexOf('/*') > head.lastIndexOf('*/')) {
        const text = blankBlockComments(source), end = text.search(/^(?:func|type|var|const)\b/m);
        head = end < 0 ? text : text.slice(0, end);
    }
    let own = null;
    const outside = []; // packages of other modules, by the name the file uses them under
    for (const m of head.matchAll(IMPORT_SPEC)) {
        const segs = m[2].split('/');
        const last = /^v\d+$/.test(segs[segs.length - 1]) && segs.length > 1 ? segs[segs.length - 2] : segs[segs.length - 1];
        const local = m[1] ?? last;
        const known = Object.hasOwn(WELL_KNOWN_IMPORTS, local) ? WELL_KNOWN_IMPORTS[local] : null;
        if (known && !known.includes(m[2])) (own ??= new Set()).add(local);
        if (segs[0].includes('.') && /^[A-Za-z_]\w*$/.test(local) && local !== '_') outside.push(local);
    }
    // a package the file gives type arguments to (`xsync.NewMapOf[string, *Node]()`, `mapset.Set[*Node]`)
    // is generic over its caller's types: what its values hand back may be the repository's own
    let generic = null;
    if (outside.length && cut >= 0) {
        for (const m of source.slice(cut).matchAll(new RegExp('\\b(' + outside.join('|') + ')\\.[A-Za-z_]\\w*\\[', 'g'))) (generic ??= new Set()).add(m[1]);
    }
    if (!own && !generic) return null;
    return { ...go, externalReceivers: own ? new Set([...go.externalReceivers].filter(n => !own.has(n))) : go.externalReceivers, genericCallers: generic };
}

export const go = {
    id: 'go',
    grammar: 'go',
    extensions: ['.go'],
    family: 'go',
    query: QUERY,
    implicitThis: false,
    selfNames: [],
    externalReceivers: new Set(['fmt', 'os', 'strings', 'strconv', 'errors', 'io', 'bytes', 'sync', 'time', 'context',
        'log', 'math', 'sort', 'regexp', 'filepath', 'reflect', 'atomic', 'bufio', 'unicode', 'utf8', 'json', 'xml',
        'hex', 'base64', 'rand', 'runtime', 'testing', 'assert', 'require', 'ioutil', 'url', 'unsafe']),
    builtinCalls: BUILTIN_CALLS,
    testFile: /_test\.go$|(^|\/)testdata\//,
    commentTypes: ['comment'],
    docWrappers: new Set(['type_declaration', 'const_declaration', 'var_declaration']),
    docOf,
    parseImport,
    isModuleLevel,
    isExported: (node, name) => /^[A-Z]/.test(name),
    visibility: (node, name) => (name && /^[a-z_]/.test(name) ? 'private' : null),
    isPrimitiveType: (t) => PRIMITIVES.has(t),
    // `(T, error)` results: the value is the first element
    mapIterValues: true, // `for _, v := range m` binds values
    packageValues: true, // a bare identifier that is not local is a package-level variable
    outerNames: true,
    names,
    localRange,
    qualifiedTypes: true, // types keep their package (`http.Request`)
    // a value of a type declared outside the repository has no member declared in it (no extension
    // methods, no open classes): what is called on one leaves the repository
    closedTypes: true,
    // a method of an embedded struct is called as written: the outer type's method of the same name
    // shadows it, it does not override it. Only an interface dispatches to another type's method
    staticEmbedding: true,
    // the result types of a function value, from the literal bound to a name or from its written type
    funcResults(expr, type) {
        if (expr?.type === 'func_literal') { const r = expr.childForFieldName('result'); return r ? signatureTypes('f() ' + r.text, 'f')?.results ?? [] : []; }
        const t = type?.trim();
        return t && /^func\s*\(/.test(t) ? signatureTypes('f' + t.slice(4).trimStart(), 'f')?.results ?? null : null;
    },
    // …unless the package is generic over its caller's types (`slices.Max(xs).String()`): the result
    // of a call into one of these stays unknown
    genericPackages: /(?:^|\/)(?:slices|maps|cmp|iter|unique|weak|lo|ptr|pointer|generics?|optional|option|mo|must|sync|atomic|golang-set|golang-lru|xsync|gods|btree|ttlcache|orderedmap|collections?|containers?)(?:\/v\d+)?$/,
    sliceOf: (node) => (node.type === 'slice_expression' ? node.childForFieldName('operand') : null),
    // `new(T)` and `make(T, …)` are values of T, `append(xs, …)` one of what xs is; `*p` has the members of p
    receiverDescriptor(node, recurse, typeOf) {
        if (node.type === 'unary_expression' && node.childForFieldName('operator')?.text === '*') return recurse(node.childForFieldName('operand'));
        // the type of a collection's elements, for the literals among them that leave it out
        if (/^(?:slice|array|map)_type$/.test(node.parent?.type)) { const tt = typeOf(node.text); return tt ? 'as ' + tt : '?'; }
        if (node.type !== 'call_expression') return undefined;
        const fn = node.childForFieldName('function');
        if (fn?.type !== 'identifier' || (fn.text !== 'new' && fn.text !== 'make' && fn.text !== 'append')) return undefined;
        const arg = node.childForFieldName('arguments')?.namedChildren[0];
        if (fn.text === 'append') return arg && recurse(arg);
        const tt = arg ? typeOf(arg.text) : null;
        return tt ? 'new ' + tt : undefined;
    },
    specForSource, // a file that imports its own `sync` or `ioutil` means that one
    methodShape, // interfaces are satisfied by name and signature
    stdInterface, // …and the standard library's, embedded by name, have the methods declared there
    stdInterfaces,
    inlineMemberType: structFieldType, // `struct { in Request; want, got string }` written in place…
    inlineType: 'struct_type',         // …whose fields are definitions of their own, where it is written
    // a call that yields several values is, as one value, its first (`v, err := f()` binds v to it);
    // the others are read from the signature (`f().1`, see multiResults in extract.mjs)
    cleanType: firstResult,
    multiResults: true,
    // a name declared in a function is that local wherever it is in scope, whatever package the file imports under it
    localShadows: true,
    resultTypes: (sig, name) => signatureTypes(sig, name)?.results ?? null,
    // …and of a field, variable or named type that is a function: `New func() Module`, `Factory func(v Val) (Matcher, error)`
    funcValueResults: (sig, name) => (sig && sig.startsWith(name) && /^\s*func\s*\(/.test(sig.slice(name.length)) ? signatureTypes(sig.slice(name.length), 'func')?.results ?? null : null),
    refineKind(kind, d, parent) {
        if (d.node.type === 'method_elem') return 'method';
        return kind;
    },
    fileInfo,
    bodyField: 'body',
};

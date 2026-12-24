/**
 * Every name a declaration gives is a definition of its own: the second of `X, Y int`, those a pattern takes out of a value,
 * the ones given no value, or only on some condition. A name the index does not know answers "no such symbol" to whoever asks
 * where it is used, so each of these is used by the marked lines (see checkUses).
 */
import test from 'node:test';
import { checkUses } from './helpers.mjs';

test('typescript: names taken out of a value, declared without one, in parentheses, in a namespace', (t) => checkUses(t, {
    'src/global.d.ts': 'declare const __DEV__: boolean;\n',
    'src/lib.ts': `export const { auth, signIn: login, handlers = {}, ...others } = NextAuth(1);
export const [Provider, useIt] = create();
export let late: number;
export const paren = (globalThis as any).size, second = 2;
export const Base = mixin(Object);
export namespace Kinds { export const One = 1; export let two: number; }
`,
    'src/use.ts': `import { auth, login, handlers, others, Provider, useIt, late, paren, second, Base, Kinds } from './lib';
export function go() {
    if (__DEV__) auth(); //= __DEV__ auth
    login(useIt(Provider)); //= login useIt Provider
    return [late, paren, second, handlers, others]; //= late paren second handlers others
}
class Sub extends Base {} //= Base
export const made = [new Base(), Kinds.One, Kinds.two]; //= Base Kinds Kinds.One Kinds.two
`,
}));

test('javascript: a class made by a call, extended and instantiated through its variable', (t) => checkUses(t, {
    'src/other.js': 'class Model {}\nclass Item {}\nmodule.exports = { Model, Item }; //= src/other.js:Model src/other.js:Item\n',
    'src/a.js': `const { Item } = lib();
const Model = define('model');
class User extends Model {} //= src/a.js:Model
const one = new Item(); //= src/a.js:Item
exports.make = () => [new Model(), one, User]; //= src/a.js:Model one User
`,
}));

test('python: names assigned together, on a condition, or to what a call returns', (t) => checkUses(t, {
    'app/lib.py': `import sys
first, second = 1, 2
one = other = 3
try:
    import numpy
    HAS_NUMPY = True
except ImportError:
    HAS_NUMPY = False
if sys.platform == 'win32':
    SEP = ';'
Base = declarative_base()
class Box:
    low, high = 0, 9
    if first: #= first
        extra = 1
    def __init__(self):
        self.left, self.right = 1, 2 #= Box.left Box.right
`,
    'app/use.py': `from app import lib
from app.lib import first, second, one, other, SEP, Base, Box
class User(Base): #= Base
    pass
class Post(lib.Base): #= Base
    pass
def go(b: Box): #= Box
    return first + second + one + other #= first second one other
def rest(b: Box): #= Box
    return b.low + b.high + b.extra + b.right, SEP, lib.HAS_NUMPY #= Box.low Box.high Box.extra Box.right SEP HAS_NUMPY
`,
}));

test('go: the names of one declaration', (t) => checkUses(t, {
    'go.mod': 'module example.com/m\n\ngo 1.21\n',
    'a.go': `package m

type Point struct{ X, Y int }

var one, two = 1, 2

const (
	Three, Four = 3, 4
	Five, Six   = iota, "x"
)

func use(p Point) int { //= Point
	return p.X + p.Y + one + two //= Point.X Point.Y one two
}

var rest = []any{Three, Four, Five, Six} //= Three Four Five Six
`,
}, { unused: ['rest'] }));

test('java: the fields of one declaration', (t) => checkUses(t, {
    'src/a/P.java': `package a;
class P {
    int x, y;
    static final int LOW = 1, HIGH = 2;
    int sum() { return x + y + LOW + HIGH; } //= P.x P.y P.LOW P.HIGH
}
`,
}));

test('the other languages: each name of a declaration is a definition', (t) => checkUses(t, {
    'a.cs': 'class A { int first, second; }\n',
    'a.c': 'struct point { int x, y; char *a, *b; };\n',
    'a.php': '<?php\nclass K { public $p, $q; const M = 1, N = 2; }\n',
}, { unused: ['A.first', 'A.second', 'point.x', 'point.y', 'point.a', 'point.b', 'K.p', 'K.q', 'K.M', 'K.N'] }));

test("a name everybody knows is the file's own when the file takes it from somewhere else", async (t) => {
    await checkUses(t, {
        // `logging` is Python's unless it is a module of the repository; the same for a variable imported from one
        'pkg/__init__.py': '', 'pkg/utils/__init__.py': '',
        'pkg/utils/logging.py': 'def get_logger(name):\n    return Logger(name)\n\n\nclass Logger:\n    def announce(self, m):\n        return m\n\n\nlogger = Logger()\n',
        'pkg/model.py': 'from .utils import logging\n\nlogger = logging.get_logger(__name__)  #= pkg/utils/logging.py:get_logger\n\n\ndef run():\n    logger.announce("x")  #= pkg/utils/logging.py:Logger.announce\n',
        'pkg/other.py': 'from pkg.utils.logging import logger\n\nlogger.announce("x")  #= pkg/utils/logging.py:Logger.announce\n',
        'pkg/std.py': 'import json\nimport logging\nimport os.path as path\n\nlogging.get_logger("x")\nlogging.getLogger("x")\npath.join("a", json.dumps({}))\n',
        // …and in TypeScript, Java, Kotlin and PHP
        'web/math.ts': 'export function parse(s: string) { return s; }\nexport const Math = { twice(n: number) { return 2 * n; } };\n',
        'web/use.ts': "import * as JSON from './math';\nimport { Math } from './math';\nimport assert from 'node:assert';\nassert.ok(JSON.parse('x')); //= web/math.ts:parse\nexport const b = Math.twice(2); //= web/math.ts:Math.twice\n",
        'j/app/Objects.java': 'package app;\n\npublic class Objects {\n    public static int twice(int n) { return 2 * n; }\n    public static int hash(int n) { return n; }\n}\n',
        'j/app/Use.java': 'package app;\n\npublic class Use {\n    int a() { return Objects.twice(2); } //= j/app/Objects.java:Objects.twice\n}\n',
        'j/other/Std.java': 'package other;\n\nimport java.util.*;\n\npublic class Std {\n    int a() { return Objects.hash(2); }\n}\n',
        'k/log/Log.kt': 'package k.log\n\nobject Log {\n    fun note(s: String) = s\n}\n',
        'k/log/Use.kt': 'package k.log\n\nfun use() = Log.note("x") //= k/log/Log.kt:Log.note\n',
        'app/Models/File.php': '<?php\nnamespace App\\Models;\n\nclass File\n{\n    public static function upload($f) { return $f; }\n}\n',
        'app/Models/Folder.php': '<?php\nnamespace App\\Models;\n\nclass Folder\n{\n    public function add($f) { return File::upload($f); } //= app/Models/File.php:File.upload\n}\n',
        'app/Http/Upload.php': '<?php\nnamespace App\\Http;\n\nuse App\\Models\\File;\n\nclass Upload\n{\n    public function store($f) { return File::upload($f); } //= app/Models/File.php:File.upload\n}\n',
        'app/Http/Disk.php': '<?php\nnamespace App\\Http;\n\nuse Illuminate\\Support\\Facades\\File;\n\nclass Disk\n{\n    public function store($f) { return File::upload($f); }\n}\n',
    });
});

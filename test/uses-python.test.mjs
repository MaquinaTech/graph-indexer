/**
 * Python: which definition each use reaches, for the ways of writing one that a type checker (pyright) counts and an index of
 * names misses: elements taken out of a collection, what a variable holds after each assignment, a factory handed a class,
 * the names of a class body. The expected uses are written in the sources (see checkUses): each definition is used on its
 * marked lines and nowhere else, and classes with members of the same names stand by to catch a guess.
 */
import test from 'node:test';
import { checkUses } from './helpers.mjs';

const RULES = `
from typing import Dict, List, Optional, Tuple, Union

class Rule:
    name: str
    subs: "List[Rule]"
    def match(self, x): ...
class Other:
    size: int
    name: str
    def match(self, x): ...
class Decoy:
    name: str
    size: int
    def match(self, x): ...
class Table:
    rules: List[Rule]
    by_name: Dict[str, Rule]
    many: Dict[str, List[Rule]]
    def __init__(self, extra: Optional[Rule] = None):
        self.extra = extra
def pairs() -> List[Tuple[Rule, Other]]: ...
`;

test('python: the elements of a collection, however they are taken out', (t) => checkUses(t, {
    'app/rules.py': RULES,
    'app/use.py': `
import copy
from .rules import Table, pairs
def loops(t: Table):
    for r in t.rules[1:]: r.match(1)  #= Rule.match
    for k, v in t.by_name.items(): v.match(2)  #= Rule.match
    for i, w in enumerate(t.rules): w.match(3)  #= Rule.match
    for a, b in zip(t.rules, t.rules): b.match(4)  #= Rule.match
    for i, (k, v2) in enumerate(t.by_name.items()): v2.match(5)  #= Rule.match
    for r2 in t.many["a"]: r2.match(6)  #= Rule.match
    for k, rs in t.many.items():
        for r3 in rs: r3.match(7)  #= Rule.match
    for r4, o in pairs():
        r4.match(8); o.size  #= Rule.match Other.size
    [q.match(9) for q in t.rules]  #= Rule.match
    t.rules.sort(key=lambda q: q.name)  #= Rule.name
    list(map(lambda q: q.match(11), t.rules))  #= Rule.match
    {k: v.match(10) for k, v in t.by_name.items()}  #= Rule.match
def one(t: Table, name):
    z = sorted(t.rules, key=lambda q: q.name)[0]  #= Rule.name
    z.match(1)  #= Rule.match
    n = next((r for r in t.rules if r.name == name), None)  #= Rule.name
    n.match(2)  #= Rule.match
    if (m := t.by_name.get(name)): m.match(3)  #= Rule.match
    c = copy.copy(m)
    c.match(4)  #= Rule.match
    rs = [r for r in t.rules if r.name]  #= Rule.name
    rs[0].match(5)  #= Rule.match
    tail = t.rules[1:]
    tail[0].match(6)  #= Rule.match
    t.rules[0].subs[0].match(7)  #= Rule.subs Rule.match
    u = t.extra or t.rules[0]
    u.match(8)  #= Rule.match
`,
}, { unused: ['Decoy.match', 'Decoy.name', 'Decoy.size', 'Other.match'] }));

test('python: types that are aliases, quoted, cast, one of several or asserted', (t) => checkUses(t, {
    'app/rules.py': RULES + `
Pair = Union[Rule, Other]
Rules = List[Rule]
Same = Rule
Either = "Rule | None"
type New = Rule | Other
`,
    'app/use.py': `
import typing
from typing import cast, Any, Union
from .rules import Rule, Other, Pair, Rules, Same, New
def both(x: Union[Rule, Other], y: "Rule | None"):
    x.size  #= Other.size
    y.match(1)  #= Rule.match
def told(x: Any, p: Pair, rs: Rules, s: Same, n: New):
    cast(Rule, x).match(2)  #= Rule.match
    q = typing.cast("Rule", x)
    q.match(3)  #= Rule.match
    p.size  #= Other.size
    rs[0].match(5)  #= Rule.match
    for r in rs: r.match(6)  #= Rule.match
    s.match(7)  #= Rule.match
    n.size  #= Other.size
def narrowed(w):
    assert isinstance(w, Rule), "no"
    w.match(4)  #= Rule.match
`,
}, { unused: ['Decoy.match', 'Decoy.size'] }));

test('python: a variable is what it was last given on the way there', (t) => checkUses(t, {
    'app/rules.py': RULES,
    'app/use.py': `
from .rules import Rule, Other
def again(a, b):
    y = Other()
    y.match(1)  #= Other.match
    y = Rule()
    y.match(2)  #= Rule.match
    x = None
    if a:
        x = Rule()
        x.match(3)  #= Rule.match
    else:
        x = Other()
        x.match(4)  #= Other.match
def declared(third: Rule = None):
    if not third:
        third = Rule()
    third.match(5)  #= Rule.match
class Nest:
    def __init__(self):
        self.done = False  #= Nest.done
        self.conn = None  #= Nest.conn
    def open(self):
        self.conn = Rule()  #= Nest.conn
        self.conn.match(6)  #= Nest.conn Rule.match
        def inner():
            self.done = True  #= Nest.done
            self.conn.match(7)  #= Nest.conn Rule.match
        return inner
class Err(Exception):
    def why(self): ...
def caught():
    try: pass
    except Err as e: e.why()  #= Err.why
`,
}, { unused: ['Decoy.match'] }));

test('python: a factory returns an instance of the class it is handed', (t) => checkUses(t, {
    'app/make.py': `
from typing import Callable, TypeVar
T = TypeVar("T")
P = TypeVar("P")
class Item:
    def hit(self, n): ...
class Decoy:
    def hit(self, n): ...
def build(cls: type[T], *args) -> T: ...
def make(factory: Callable[..., P], x: int) -> P: ...
class Box:
    def get(self, token: type[T]) -> T: ...
def new[U](cls: type[U]) -> U: ...
`,
    'app/use.py': `
from .make import Item, build, make, Box, new
def go():
    q = build(Item, 1)
    q.hit(1)  #= Item.hit
    make(Item, 1).hit(2)  #= Item.hit
    b = Box()
    r = b.get(Item)
    r.hit(3)  #= Item.hit
    new(Item).hit(4)  #= Item.hit
`,
}, { unused: ['Decoy.hit'] }));

test('python: the fields a constructor is given by keyword, and the names of a class body', (t) => checkUses(t, {
    'app/seg.py': `
from dataclasses import dataclass
from typing import NamedTuple
ONE = ("z",)
class Seg(NamedTuple):
    uri: str
    num: int = 0
@dataclass
class Dim:
    width: int
    @classmethod
    def square(cls, w):
        return cls(width=w)  #= Dim.width
    def area(self): return self.width  #= Dim.width
    def again(self): return self.__class__(width=1).area()  #= Dim.width Dim.area
class Init:
    name = "x"
    def __init__(self, name): self.name = name  #= Init.name
class Fields:
    ONE = ("a",)
    ALL = (*ONE, "b")  #= Fields.ONE
    BY = {"one": ONE, **{k: 1 for k in ALL}}  #= Fields.ONE Fields.ALL
    def m(self):
        return ONE  #= ONE
s = Seg(uri="u", num=1)  #= Seg.uri Seg.num
d = Dim(width=3)  #= Dim.width
i = Init(name="n")
`,
}));

test('python: a constant or a function named as a value, and the locals that hide one', (t) => checkUses(t, {
    'app/vals.py': `
FLAG = False
COUNT = 0
def ws_dependency(): ...
def match(x): return x
def name(): return 1
def flip():
    global FLAG  #= FLAG
    FLAG = True  #= FLAG
    if FLAG: return COUNT  #= FLAG COUNT
def over(app):
    app.overrides[ws_dependency] = 3  #= ws_dependency
    return {"a": COUNT, "b": [match]}  #= COUNT match
def shadow(xs):
    for match, name in xs: print(match, name)
    try: pass
    except ValueError as match: print(match)
    return match
def after(): return name  #= name
`,
}));

test('python: a member reached through a module, under each way of importing it', (t) => checkUses(t, {
    'pkg/__init__.py': '',
    'pkg/types_.py': `
LIMIT = 3
class Item:
    def hit(self, n): ...
    @classmethod
    def get(cls, n) -> "Item": ...  #= Item
def build(x): ...
def range(n): ...
`,
    'pkg/use.py': `
from . import types_ as _t
from . import types_
import pkg.types_ as pt
import pkg.types_
from pkg.types_ import range
_t.build(1)  #= build
types_.build(2)  #= build
pt.build(3)  #= build
pkg.types_.build(4)  #= build
_t.Item().hit(1)  #= Item Item.hit
print(_t.LIMIT, types_.LIMIT)  #= LIMIT
print(pt.LIMIT)  #= LIMIT
print(pkg.types_.LIMIT)  #= LIMIT
pkg.types_.Item.get(5).hit(2)  #= Item Item.get Item.hit
range(3)  #= range
`,
    'top.py': `
from pkg import types_
types_.build(5)  #= build
`,
    'first.py': `
from . import top
`,
}));

test('python: a repository with several projects that each have a package `app`', (t) => checkUses(t, {
    'services/a/app/__init__.py': '',
    'services/a/app/models.py': 'class User: pass\nLIMIT = 1\n',
    'services/a/app/main.py': 'from app.models import User, LIMIT\ndef go(): return User(), LIMIT #= services/a/app/models.py:User services/a/app/models.py:LIMIT\n',
    'services/b/app/__init__.py': '',
    'services/b/app/models.py': 'class User: pass\nLIMIT = 2\n',
    'services/b/app/main.py': 'import app.models as m\ndef go(): return m.User(), m.LIMIT #= services/b/app/models.py:User services/b/app/models.py:LIMIT\n',
    'services/c/src/app/__init__.py': '',
    'services/c/src/app/models.py': 'class User: pass\nLIMIT = 3\n',
    'services/c/tests/test_it.py': 'from app import models\ndef test_go(): assert models.User() and models.LIMIT #= services/c/src/app/models.py:User services/c/src/app/models.py:LIMIT\n',
}));

test('python: a package that has no __init__.py, and a library of the name of some module', (t) => checkUses(t, {
    'app/lib.py': 'LIMIT = 1\nclass Base: pass\ndef run(): pass\n',
    'app/sub/deep.py': 'LIMIT = 1\nclass Base: pass\ndef run(): pass\n',
    'app/use.py': `from app import lib
from app.sub import deep as d
class A(lib.Base): pass #= app/lib.py:Base
class B(d.Base): pass #= app/sub/deep.py:Base
x = [lib.LIMIT, d.LIMIT] #= app/lib.py:LIMIT app/sub/deep.py:LIMIT
lib.run() #= app/lib.py:run
d.run() #= app/sub/deep.py:run
`,
    'tools/platform.py': 'def system(): pass\n',
    'app/name.py': 'import platform\nprint(platform.system())\n',
}, { unused: ['system'] }));

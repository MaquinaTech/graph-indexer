/**
 * The type a value has where it is used: a field given two kinds of value, one its base declares, a
 * name bound again by a loop or a `with`, an object that is called. Every line that uses a definition
 * carries its name in a trailing comment (see checkUses).
 */
import { test } from 'node:test';
import { checkUses } from './helpers.mjs';

test('typescript: a field keeps the type it is declared with, there or in a base, whatever it is assigned', (t) => checkUses(t, {
    'client.ts': `export interface Serializer { serialize(v: unknown): string }
export class JsonSerializer implements Serializer { serialize(v: unknown) { return JSON.stringify(v); } }
export class CustomSerializer implements Serializer { serialize(v: unknown) { return 'custom'; } }
export abstract class Client { protected serializer: Serializer; protected plain; }
export class KafkaClient extends Client {
  constructor(options: any) { super(); this.serializer = (options && (options as any).serializer) || new JsonSerializer(); this.plain = new JsonSerializer(); }
  publish(v: unknown) { return this.serializer.serialize(v); } //= Serializer.serialize
  other(v: unknown) { return this.plain.serialize(v); } //= JsonSerializer.serialize
}
export class Own {
  private s: Serializer;
  constructor() { this.s = new CustomSerializer(); }
  go() { return this.s.serialize(1); } //= Serializer.serialize
}
`,
}, { unused: ['CustomSerializer.serialize'] }));

test('python: a name bound again to something unknown is no longer what it was', (t) => checkUses(t, {
    'flow.py': `class Reader:
    def close(self): return 1
class Writer:
    def close(self): return 2
    def total(self): return 3

def run(extra, ys):
    item = Reader()
    item.close()  #= Reader.close
    for item in [Writer(), Writer()] + extra:
        item.close()
    return [item.close() for item in extra + ys]

def imports():
    item = Reader()
    item.close()  #= Reader.close
    import json as item
    item.close()

def errors(xs):
    item = Reader()
    try:
        item.close()  #= Reader.close
    except (KeyError, ValueError) as item:
        item.close()
    *item, z = xs
    item.close()
`,
}, { unused: ['Writer.close'] }));

test('python: a field given two kinds of value is one of them, not the first', async (t) => {
    const { intel } = await checkUses(t, {
        'state.py': `class Idle:
    def handle(self): return 1
    def only(self): return 1
class Running:
    def handle(self): return 2

class Machine:
    def __init__(self):
        self.state = Idle()  #= Idle
        self.kept = None
        self.told: Idle = Running()  #= Idle Running
    def start(self):
        self.state = Running()  #= Running
        self.kept = Idle()  #= Idle
    def tick(self):
        self.state.handle()
        self.state.only()  #= Idle.only
        self.kept.handle()  #= Idle.handle
        self.told.handle()  #= Idle.handle
`,
    });
    t.assert.ok(!intel.store.get("SELECT 1 FROM refs WHERE line = 16 AND name = 'handle' AND dst_id IS NOT NULL AND conf >= 0.7"), 'the call is not given to either');
});

test('python: `with x as v` is what `__enter__` gives, `obj(…)` what `__call__` does', (t) => checkUses(t, {
    'ctx.py': `from contextlib import contextmanager
from typing import Iterator

class Out:
    def show(self): pass
class Cursor:
    def close(self): pass
class Conn:
    def close(self): pass
    def __enter__(self) -> Cursor: return Cursor()  #= Cursor
    async def __aenter__(self) -> Out: return Out()  #= Out
class Same:
    def close(self): pass
    def __enter__(self): return self
class Model:
    def show(self): pass
    def __call__(self, x) -> Out: return Out()  #= Out
class Session:
    def commit(self): pass

@contextmanager
def session() -> Iterator[Session]:  #= Session
    yield Session()  #= Session

def run(model: Model):  #= Model
    with Conn() as cur:  #= Conn
        cur.close()  #= Cursor.close
    with Same() as s:  #= Same
        s.close()  #= Same.close
    with session() as z:  #= session
        z.commit()  #= Session.commit
    with open('x') as fh:
        fh.close()
    out = model(3)
    out.show()  #= Out.show
    m = Model()  #= Model
    m(1).show()  #= Out.show

async def later():
    async with Conn() as o:  #= Conn
        o.show()  #= Out.show

class Runner:
    def __init__(self):
        self.model = Model()  #= Model
    def go(self):
        out = self.model(3)
        out.show()  #= Out.show
`,
}, { unused: ['Conn.close', 'Model.show'] }));

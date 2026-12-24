/**
 * Two types that share a name. One writes a type with its package or module (`httpx.Client`, `java.util.Date`, `a.User`) just
 * because another of that name is about, so what is written before the name decides which one it is; and where nothing says it,
 * what is found through the type is no more certain than the type. See checkUses for the marks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUses } from './helpers.mjs';

/** How sure the index is of the use of `name` at `file:line` (0: not bound). */
const sureOf = (intel, at, name) => intel.store.get('SELECT r.conf FROM refs r JOIN files f ON f.id = r.file_id WHERE f.path = ? AND r.line = ? AND r.name = ? AND r.dst_id IS NOT NULL', ...at.split(':'), name)?.conf ?? 0;

test('python: a type written with its module is that module’s, and super() is never the class it is written in', (t) => checkUses(t, {
    'app/client.py': `import httpx
class Client(httpx.Client):
    def request(self, *a):
        return super().request(*a)
    def close(self): return 1
`,
    'app/store.py': 'class Client:\n    def close(self): return 2\n    class Row:\n        def cells(self): return 3\n',
    'app/other.py': `import httpx
from app import store
from app.client import Client
class Tracing(httpx.Client):
    def go(self):
        return self.request('x')
class Mine(Client): #= app/client.py:Client
    def request(self, *a):
        return super().request(*a) #= app/client.py:Client.request
class Stored(store.Client): #= app/store.py:Client
    def shut(self):
        return self.close() #= app/store.py:Client.close
def outside(c: httpx.Client, d: "httpx.Client"):
    c.close()
    d.close()
def inside(c: Client, s: store.Client, r: store.Client.Row): #= app/client.py:Client app/store.py:Client Client.Row
    c.close() #= app/client.py:Client.close
    s.close() #= app/store.py:Client.close
    r.cells() #= Client.Row.cells
`,
}));

test('typescript: a type written with its namespace, one of a library, and `T["member"]`', (t) => checkUses(t, {
    'a.ts': 'export class User { save() {} }\nexport namespace Geo { export class Point { norm() {} } export const PI = 3; export const area = () => PI; } //= Geo.PI\n',
    'b.ts': 'export class User { save() {} }\nexport class Point { norm() {} }\nexport class Server { listen(p: number) {} }\n',
    'server.ts': `import * as http from 'http';
export class Server extends http.Server { listen(p: any) { return super.listen(p); } }
`,
    'use.ts': `import * as a from './a';
import { Geo } from './a';
import { User } from './b';
import http from 'http';
export function f(x: a.User, y: User, z: a.User[], g: Geo.Point, h: http.Server, r: React.Point) { //= a.ts:User b.ts:User Geo Geo.Point
    x.save(); //= a.ts:User.save
    y.save(); //= b.ts:User.save
    z[0].save(); //= a.ts:User.save
    g.norm(); //= Geo.Point.norm
    h.listen(1);
    r.norm();
}
`,
    'scene.ts': `export class Scene { mutate(n: number) { return n; } }
export class App { scene = new Scene(); list: Scene[] = []; mutate(n: number) { return this.scene.mutate(n); } } //= Scene App.scene Scene.mutate
export type Ctx = { scene: App['scene'] }; //= App App.scene
export function one(ctx: Ctx) { ctx.scene.mutate(1); } //= Ctx Ctx.scene Scene.mutate
export function two(scene: App['scene'], some: App['list']) { scene.mutate(2); some[0].mutate(3); } //= App App.scene App.list Scene.mutate
`,
}, { unused: ['server.ts:Server.listen', 'b.ts:Server.listen', 'b.ts:Point.norm', 'App.mutate'] }));

test('java: types of a package by their full name, nested types by an import, builders', (t) => checkUses(t, {
    'a/Date.java': 'package a;\npublic class Date extends java.util.Date {\n    public long getTime() { return super.getTime(); }\n}\n',
    'a/User.java': 'package a;\npublic class User { public String name() { return ""; } }\n',
    'b/User.java': 'package b;\npublic class User { public String name() { return ""; } }\n',
    'a/Outer.java': 'package a;\npublic class Outer { public static class Builder { public Builder set(int x) { return this; } public Outer build() { return null; } } public void run() {} } //= Outer.Builder Outer\n',
    'a/Second.java': 'package a;\npublic class Second { public static class Builder { public Builder set(int x) { return this; } } public enum Status { ON } } //= Second.Builder\n',
    'c/Use.java': `package c;
import b.User;
import a.Second.Builder;
import a.Date;
import a.Outer;
class Use {
    String conv(a.User dto, User u) { //= a/User.java:User b/User.java:User
        return dto.name() //= a/User.java:User.name
            + u.name(); //= b/User.java:User.name
    }
    long time(java.util.Date d, Date mine) { //= a/Date.java:Date
        Object o = new java.util.Date();
        return d.getTime()
            + mine.getTime(); //= a/Date.java:Date.getTime
    }
    void f(Builder p) { //= Second.Builder
        p.set(1); //= Second.Builder.set
        Builder b = new Builder(); //= Second.Builder
        b.set(2); //= Second.Builder.set
        new Outer.Builder() //= Outer Outer.Builder
            .set(1) //= Outer.Builder.set
            .build() //= Outer.Builder.build
            .run(); //= Outer.run
    }
}
`,
    'c/Wild.java': `package c;
import a.Second.*;
class Wild {
    void f(Builder p, Status s) { //= Second.Builder Second.Status
        p.set(1); //= Second.Builder.set
    }
}
`,
}));

test('rust: a type by its path, a library’s by its module, and modules written in place', (t) => checkUses(t, {
    'Cargo.toml': '[package]\nname = "my-app"\nversion = "0.1.0"\n',
    'src/lib.rs': `pub mod a;
pub mod b;
pub mod outer { pub mod inner { pub fn f() {} } pub fn f() {} }
pub fn f() {}
pub struct Error;
impl Error { pub fn kind(&self) {} } //= Error
`,
    'src/a.rs': 'pub struct Conf;\nimpl Conf { pub fn load(&self) {} } //= src/a.rs:Conf\n',
    'src/b.rs': 'pub struct Conf;\nimpl Conf { pub fn load(&self) {} } //= src/b.rs:Conf\n',
    'src/bin/use.rs': `use my_app::b::Conf;
use my_app::outer::inner;
use my_app::outer::f as of;
use std::io;
fn f1(x: my_app::a::Conf, y: Conf, e: io::Error) { //= src/a.rs:Conf src/b.rs:Conf
    x.load(); //= src/a.rs:Conf.load
    y.load(); //= src/b.rs:Conf.load
    e.kind();
    inner::f(); //= outer.inner.f
    of(); //= outer.f
    my_app::f(); //= f
}
`,
}, { unused: ['Error.kind'] }));

test('what is found through a type nothing places is likely, not certain', async (t) => {
    const { intel } = await checkUses(t, {
        'a/Widget.java': 'package a;\npublic class Widget { public void paint() {} }\n',
        'a/Handler.java': 'package a;\npublic class Handler { public void handle() {} }\n',
        'z/Use.java': 'package z;\nimport org.lib.*;\nclass Use extends Handler {\n    void f(Widget w) {\n        w.paint();\n        this.handle();\n        handle();\n    }\n}\n',
        'a/Same.java': 'package a;\nclass Same extends Handler {\n    void f(Widget w) {\n        w.paint();\n        this.handle();\n    }\n}\n',
        'src/lib.rs': 'mod own;\nmod user;\n',
        'src/own.rs': 'pub struct Panel;\nimpl Panel { pub fn redraw(&self) {} }\n',
        'src/user.rs': 'use gtk::*;\nfn f(w: &Panel) {\n    w.redraw();\n}\n',
        'py/own.py': 'class Frame:\n    def pack_it(self): pass\n',
        'py/user.py': 'from tkinter import *\ndef f(w: Frame):\n    w.pack_it()\n',
    });
    assert.deepEqual([['z/Use.java:5', 'paint'], ['z/Use.java:6', 'handle'], ['z/Use.java:7', 'handle'], ['src/user.rs:3', 'redraw'], ['py/user.py:3', 'pack_it']].filter(([at, n]) => sureOf(intel, at, n) >= 0.7), []);
    assert.deepEqual([['a/Same.java:4', 'paint'], ['a/Same.java:5', 'handle']].filter(([at, n]) => sureOf(intel, at, n) < 0.9), []);
});

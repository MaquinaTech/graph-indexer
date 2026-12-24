/**
 * Java: which definition each use reaches, for the ways of writing one that javac counts and an index of names misses: fields,
 * constants, the parameter of a lambda, a variable a pattern declares, a type by its full name. The expected uses are written
 * in the sources (see checkUses): each definition is used on its marked lines and nowhere else, and classes with members of
 * the same names stand by to catch a guess.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUses, writeFile } from './helpers.mjs';

const LIB = {
    'src/a/b/Tag.java': `package a.b;
public class Tag {
    public String name;
    public String text() { return name; } //= Tag.name
    public Tag parent() { return null; }
    public static Tag valueOf(String s) { return null; }
    public boolean ok() { return true; }
}
`,
    'src/a/b/Decoy.java': `package a.b;
public class Decoy {
    public String name;
    public String text() { return null; }
    public Decoy parent() { return null; }
    public static Decoy valueOf(String s) { return null; }
    public boolean ok() { return true; }
    public static Decoy of(String s) { return null; }
}
`,
    'src/a/b/Parser.java': `package a.b;
import java.util.*;
import java.util.function.*;
public class Parser {
    public static final String SVG = "svg";
    public static final Tag Root = null;
    public static Parser of(String s) { return null; }
    public List<Tag> tags() { return null; }
    public Map<String, Tag> byName() { return null; }
    public Optional<Tag> first() { return null; }
    public void each(Consumer<Tag> f) { }
}
`,
};
const DECOYS = ['Decoy.name', 'Decoy.text', 'Decoy.parent', 'Decoy.valueOf', 'Decoy.ok', 'Decoy.of'];

test('java: the parameter of a lambda, and what a collection hands out', (t) => checkUses(t, {
    ...LIB,
    'src/a/b/Visitor.java': 'package a.b;\npublic interface Visitor { void visit(Tag tag, int depth); default void end() { } }\n',
    'src/a/Use.java': `package a;
import a.b.*;
import java.util.*;
import java.util.function.*;
import java.util.stream.*;
class Use {
    static void walk(Visitor v, Tag t) { v.visit(t, 1); } //= Visitor.visit
    void two(BiConsumer<String, Tag> f, Predicate<? super Tag> p, Function<Tag, String> g) { }
    void lambdas(Parser p, List<Tag> tags) {
        tags.forEach(x -> x.text()); //= Tag.text
        tags.stream().filter(x -> x.ok()).forEach(y -> y.text()); //= Tag.ok Tag.text
        tags.sort((l, r) -> l.name.compareTo(r.name)); //= Tag.name
        p.first().map(x -> x.text()); //= Parser.first Tag.text
        p.byName().forEach((k, v) -> v.text()); //= Parser.byName Tag.text
        p.each(x -> x.text()); //= Parser.each Tag.text
        two((s, x) -> x.text(), y -> y.ok(), z -> { return z.text(); }); //= Tag.text Tag.ok
        walk((tag, depth) -> tag.text(), null); //= Tag.text
    }
    void taken(Parser p, List<Tag> tags) {
        p.first().get().text(); //= Parser.first Tag.text
        p.first().orElse(null).text(); //= Parser.first Tag.text
        for (Map.Entry<String, Tag> e : p.byName().entrySet()) e.getValue().text(); //= Parser.byName Tag.text
        for (Tag z : p.tags()) z.text(); //= Parser.tags Tag.text
        List<Tag> some = tags.stream().filter(Tag::ok).collect(Collectors.toList()); //= Tag.ok
        some.get(0).text(); //= Tag.text
        Iterator<Tag> it = tags.iterator();
        it.next().text(); //= Tag.text
        var v = tags.get(0);
        v.text(); //= Tag.text
    }
}
`,
}, { unused: DECOYS }));

test('java: fields and constants, by a bare name, a class, an import or a label', (t) => checkUses(t, {
    ...LIB,
    'src/a/b/Kind.java': `package a.b;
public enum Kind {
    RED, BLUE;
    static final int MAX = 3;
    int max = MAX; //= Kind.MAX
}
`,
    'src/a/b/Names.java': 'package a.b;\npublic class Names { public static class Inner { public static final String KEY = "k"; } public static final int LIMIT = 1; }\n',
    'src/a/Base.java': 'package a;\nclass Base { protected int depth; static final int SIZE = 2; int check; void check(int n) {} }\n',
    'src/a/Use.java': `package a;
import a.b.*;
import static a.b.Names.LIMIT;
import static a.b.Names.Inner.KEY;
class Use extends Base {
    static final int SIZE = 4;
    String go(Kind k, Tag t, int depth) {
        if (Parser.SVG.equals(KEY)) return Parser.Root.name; //= Parser.SVG Names.Inner.KEY Parser.Root Tag.name
        switch (k) { case RED: return ""; default: break; } //= Kind.RED
        int n = LIMIT + SIZE + Kind.BLUE.max; //= Names.LIMIT Use.SIZE Kind.BLUE Kind.max
        this.depth = depth; //= Base.depth
        check(check); //= Base.check
        return t.name; //= Tag.name
    }
    int up() { return depth; } //= Base.depth
}
`,
}, { unused: ['Decoy.name', 'Base.SIZE'] }));

test('java: a constant of an enum is a value of it', (t) => checkUses(t, {
    'src/a/Kind.java': `package a;
public enum Kind {
    RED, BLUE { int code() { return 2; } };
    int max = 1;
    int code() { return max; } //= Kind.max
    static Kind of() { return RED; } //= Kind.RED
    int own() { return RED.code() + BLUE.max; } //= Kind.RED Kind.BLUE Kind.code Kind.max
}
`,
    'src/a/Decoy.java': 'package a;\nclass Decoy { int max; int code() { return 1; } }\n',
    'src/a/Use.java': `package a;
class Use {
    int go(Kind k) {
        int n = Kind.BLUE.max + Kind.RED.code(); //= Kind.BLUE Kind.RED Kind.max Kind.code
        for (var q : Kind.values()) q.code(); //= Kind.code
        return Kind.of().code() + Kind.valueOf("RED").code() + Kind.values()[0].code(); //= Kind.of Kind.code
    }
}
`,
}, { unused: ['Decoy.max', 'Decoy.code'] }));

test('java: a type or a static member by its full name', (t) => checkUses(t, {
    'src/a/b/Tag.java': 'package a.b;\npublic class Tag {\n    public void text() { }\n    public static Tag valueOf(String s) { return null; } //= src/a/b/Tag.java:Tag\n}\n',
    'src/a/c/Tag.java': 'package a.c;\npublic class Tag {\n    public void text() { }\n    public static Tag valueOf(String s) { return null; } //= src/a/c/Tag.java:Tag\n}\n',
    'src/a/Use.java': `package a;
class Use {
    void go() {
        a.b.Tag t = a.b.Tag.valueOf("p"); //= src/a/b/Tag.java:Tag src/a/b/Tag.java:Tag.valueOf
        a.b.Tag u = new a.b.Tag(); //= src/a/b/Tag.java:Tag
        u.text(); //= src/a/b/Tag.java:Tag.text
        t.text(); //= src/a/b/Tag.java:Tag.text
        a.c.Tag.valueOf("x").text(); //= src/a/c/Tag.java:Tag src/a/c/Tag.java:Tag.valueOf src/a/c/Tag.java:Tag.text
    }
}
`,
}));

test('java: a variable declared by a pattern, a resource, a catch or in one of several blocks', (t) => checkUses(t, {
    'src/a/Lib.java': `package a;
class Tag implements AutoCloseable { String name; void text() {} public void close() {} }
class Other { String name; void text() {} }
class Boom extends RuntimeException { int code() { return 1; } }
class Bang extends RuntimeException { int code() { return 2; } }
record Pair(Tag left, Other right) {}
`,
    'src/a/Use.java': `package a;
class Use {
    void go(Object o, java.util.List<Tag> xs, java.util.List<Other> ys) {
        if (o instanceof Tag w) w.text(); //= Tag.text
        if (o instanceof final Other v && v.name != null) v.text(); //= Other.name Other.text
        try (Tag r = new Tag()) { r.text(); } //= Tag.text
        catch (Boom e) { e.code(); } //= Boom.code
        catch (Bang e) { e.code(); } //= Bang.code
        switch (o) {
            case Tag t -> t.text(); //= Tag.text
            case Other t when t.name != null -> t.text(); //= Other.name Other.text
            case Pair(Tag l, Other m) -> l.text(); //= Tag.text
            default -> {}
        }
        for (Tag x : xs) x.text(); //= Tag.text
        for (Other x : ys) x.text(); //= Other.text
        { Tag b = null; b.text(); } //= Tag.text
        { Other b = null; b.text(); } //= Other.text
    }
    void neg(Object o) {
        if (!(o instanceof Tag y)) return;
        y.text(); //= Tag.text
    }
}
`,
}));

test('java: a second method in an interface takes the lambdas written for it away, and an update sees it', async (t) => {
    const { intel, root } = await checkUses(t, {
        'src/a/Tag.java': 'package a;\npublic class Tag { public void text() {} }\n',
        'src/a/Decoy.java': 'package a;\npublic class Decoy { public void text() {} }\n',
        'src/a/Visitor.java': 'package a;\npublic interface Visitor { void visit(Tag tag); }\n',
        'src/a/Use.java': 'package a;\nclass Use {\n    void walk(Visitor v) {}\n    void go() { walk(tag -> tag.text()); } //= Tag.text\n}\n',
    });
    writeFile(root, 'src/a/Visitor.java', 'package a;\npublic interface Visitor { void visit(Tag tag); void end(Tag tag); }\n');
    await intel.ix.sync();
    const s = intel.findSymbols('Tag.text').matches[0];
    assert.equal(intel.references(s.id).total, 0);
});

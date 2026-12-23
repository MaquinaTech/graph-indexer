/*
 * The Java compiler's answer to "which lines use this declaration" (the counterpart of
 * bench/oracle-go for bench/eval-graph-java.mjs). javac parses and attributes every .java file of
 * the given source directories (dependencies that are not on the class path become error types;
 * what the repository declares still resolves), then every identifier, member access and method
 * reference is bound to the element it names.
 *
 *   java bench/oracle-java/Oracle.java <root> <srcdir>[,<srcdir>…] < queries.tsv > answers.json
 *
 * Queries, one per line: path<TAB>line<TAB>name, the line of a declared name (or `*`, for the list of what is declared:
 * types, methods, fields and enum constants, each with its line, column from 0, kind and the lines it spans). Answers, in order:
 *   exact     every line with a use of that element (import lines and the declaration excluded);
 *   dispatch  exact plus, for a method, the uses of the methods it overrides or implements (a call
 *             through the supertype may run it) and of the methods that override it.
 *   library   for a method, the uses of the methods of library types it overrides or implements (`Object.toString`,
 *             `List.clear`): they may run it, and nothing says that they do.
 * Output: {"files":[…], "declared":[…], "answers":[{"exact":[…],"dispatch":[…],"library":[…]} | null]}
 */
import com.sun.source.tree.*;
import com.sun.source.util.*;

import javax.lang.model.element.*;
import javax.lang.model.util.Elements;
import javax.tools.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.regex.*;
import java.util.stream.*;

public class Oracle {
    public static void main(String[] args) throws Exception {
        Path root = Paths.get(args[0]).toAbsolutePath().normalize();
        List<Path> files = new ArrayList<>();
        for (String d : args[1].split(",")) {
            try (Stream<Path> s = Files.walk(root.resolve(d))) {
                s.filter(p -> p.toString().endsWith(".java")).sorted().forEach(files::add);
            }
        }
        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        StandardJavaFileManager fm = javac.getStandardFileManager(null, null, StandardCharsets.UTF_8);
        JavacTask task = (JavacTask) javac.getTask(null, fm, d -> { }, List.of("-proc:none", "-nowarn", "-Xlint:none", "-implicit:none"), null,
                fm.getJavaFileObjectsFromPaths(files));
        Iterable<? extends CompilationUnitTree> units = task.parse();
        task.analyze();
        Trees trees = Trees.instance(task);
        SourcePositions sp = trees.getSourcePositions();
        Elements elements = task.getElements();

        Map<Element, Set<String>> uses = new HashMap<>();
        Map<Element, Set<String>> dispatched = new HashMap<>(); // …but for `super.m()`, which runs that very method and no override of it
        Map<String, Element> decls = new HashMap<>();          // "path:line:name" → element
        Map<Element, String> declLine = new HashMap<>();       // element → "path:line"
        List<ExecutableElement> methods = new ArrayList<>();
        List<String> fileList = new ArrayList<>();
        List<String> declared = new ArrayList<>();
        Set<String> unbound = new TreeSet<>();               // "name:path:line" of the names javac cannot bind

        for (CompilationUnitTree cu : units) {
            String rel = root.relativize(Paths.get(cu.getSourceFile().toUri())).toString().replace('\\', '/');
            fileList.add(rel);
            String text = cu.getSourceFile().getCharContent(true).toString();
            LineMap lines = cu.getLineMap();
            new TreePathScanner<Void, Void>() {
                void use(Tree t, long namePos, Tree on) {
                    Element e = trees.getElement(getCurrentPath());
                    if (namePos < 0) return;
                    String at = rel + ":" + lines.getLineNumber(namePos);
                    // a member of a type javac does not have (a library that is not here): it cannot say whose it is
                    if (e == null || e.asType().getKind() == javax.lang.model.type.TypeKind.ERROR) unbound.add((t instanceof IdentifierTree i ? i.getName() : t instanceof MemberSelectTree m ? m.getIdentifier() : ((MemberReferenceTree) t).getName()) + ":" + at);
                    if (e == null) return;
                    uses.computeIfAbsent(e, k -> new HashSet<>()).add(at);
                    if (on == null || !on.toString().matches("(?:.*\\.)?super")) dispatched.computeIfAbsent(e, k -> new HashSet<>()).add(at);
                }
                void decl(Tree t, String name, Pattern at) { decl(t, name, at, sp.getStartPosition(cu, t)); }
                void decl(Tree t, String name, Pattern at, long start) {
                    Element e = trees.getElement(getCurrentPath());
                    if (e == null) return;
                    long end = sp.getEndPosition(cu, t);
                    if (start < 0) return;
                    Matcher m = at.matcher(text);
                    m.region((int) start, (int) Math.min(text.length(), end < 0 ? text.length() : end));
                    if (!m.find()) return;
                    long line = lines.getLineNumber(m.start(1));
                    decls.put(rel + ":" + line + ":" + name, e);
                    declLine.put(e, rel + ":" + line);
                    if (named(e)) declared.add("{\"path\":" + json(rel) + ",\"line\":" + line + ",\"col\":" + (m.start(1) - lines.getStartPosition(line)) + ",\"name\":" + json(name)
                            + ",\"qname\":" + json(qualified(e)) + ",\"kind\":\"" + kind(e) + "\",\"start\":" + lines.getLineNumber(sp.getStartPosition(cu, t)) + ",\"end\":" + (end < 0 ? line : lines.getLineNumber(end)) + "}");
                    if (e instanceof ExecutableElement x && e.getKind() == ElementKind.METHOD) methods.add(x);
                }
                @Override public Void visitImport(ImportTree t, Void v) { return null; }
                @Override public Void visitClass(ClassTree t, Void v) {
                    String n = t.getSimpleName().toString();
                    if (!n.isEmpty()) decl(t, n, Pattern.compile("\\b(?:class|interface|enum|record)\\s+(" + Pattern.quote(n) + ")\\b"));
                    return super.visitClass(t, v);
                }
                @Override public Void visitMethod(MethodTree t, Void v) {
                    String n = t.getName().toString();
                    if (!n.equals("<init>")) decl(t, n, Pattern.compile("\\b(" + Pattern.quote(n) + ")\\s*\\("));
                    return super.visitMethod(t, v);
                }
                @Override public Void visitVariable(VariableTree t, Void v) {
                    Element e = trees.getElement(getCurrentPath());
                    if (e != null && (e.getKind() == ElementKind.FIELD || e.getKind() == ElementKind.ENUM_CONSTANT)) {
                        String n = t.getName().toString();
                        // (after the annotations: `@Column(name = "x") String name`)
                        long after = sp.getEndPosition(cu, t.getModifiers());
                        decl(t, n, Pattern.compile("\\b(" + Pattern.quote(n) + ")\\b"), after < 0 ? sp.getStartPosition(cu, t) : after);
                    }
                    // (javac reads the constant `A` of an enum as `A = new Kind()`: nobody names the type there)
                    if (e != null && e.getKind() == ElementKind.ENUM_CONSTANT && t.getInitializer() instanceof NewClassTree made) {
                        scan(t.getModifiers(), v);
                        scan(made.getArguments(), v);
                        return scan(made.getClassBody(), v);
                    }
                    return super.visitVariable(t, v);
                }
                @Override public Void visitIdentifier(IdentifierTree t, Void v) {
                    use(t, sp.getStartPosition(cu, t), null);
                    return super.visitIdentifier(t, v);
                }
                @Override public Void visitMemberSelect(MemberSelectTree t, Void v) {
                    long end = sp.getEndPosition(cu, t);
                    use(t, end < 0 ? -1 : end - t.getIdentifier().length(), t.getExpression());
                    return super.visitMemberSelect(t, v);
                }
                @Override public Void visitMemberReference(MemberReferenceTree t, Void v) {
                    long end = sp.getEndPosition(cu, t);
                    use(t, end < 0 ? -1 : end - t.getName().length(), t.getQualifierExpression());
                    return super.visitMemberReference(t, v);
                }
            }.scan(cu, null);
        }

        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        StringBuilder out = new StringBuilder("{\"files\":").append(json(fileList));
        StringBuilder answers = new StringBuilder();
        String q;
        boolean first = true;
        while ((q = in.readLine()) != null) {
            if (q.isBlank()) continue;
            if (q.equals("*")) { out.append(",\"declared\":[").append(String.join(",", declared)).append("],\"unbound\":").append(json(unbound)); continue; }
            String[] f = q.split("\t");
            Element e = decls.get(f[0] + ":" + f[1] + ":" + f[2]);
            if (!first) answers.append(',');
            first = false;
            if (e == null) { answers.append("null"); continue; }
            String self = declLine.get(e);
            Set<String> exact = new TreeSet<>(uses.getOrDefault(e, Set.of()));
            exact.remove(self);
            Set<String> dispatch = new TreeSet<>(exact), library = new TreeSet<>();
            if (e instanceof ExecutableElement m) {
                for (ExecutableElement o : methods) {
                    if (o == m || !o.getSimpleName().equals(m.getSimpleName())) continue;
                    if (elements.overrides(m, o, (TypeElement) m.getEnclosingElement()) || elements.overrides(o, m, (TypeElement) o.getEnclosingElement()))
                        dispatch.addAll(dispatched.getOrDefault(o, Set.of()));
                }
                dispatch.remove(self);
                if (m.getEnclosingElement() instanceof TypeElement type)
                    for (Element o : dispatched.keySet())
                        if (o instanceof ExecutableElement x && !declLine.containsKey(o) && x.getSimpleName().equals(m.getSimpleName()) && elements.overrides(m, x, type)) library.addAll(dispatched.get(o));
            }
            answers.append("{\"exact\":").append(json(exact)).append(",\"dispatch\":").append(json(dispatch)).append(",\"library\":").append(json(library)).append('}');
        }
        out.append(",\"answers\":[").append(answers).append("]}");
        System.out.println(out);
    }

    static String json(String x) { return "\"" + x.replace("\\", "\\\\").replace("\"", "\\\"") + "\""; }
    static String json(Collection<String> xs) { return xs.stream().map(Oracle::json).collect(Collectors.joining(",", "[", "]")); }

    /** At the top level of a file or in types that have a name: not in the body of a method, nor in an anonymous class. */
    static boolean named(Element e) {
        Element o = e.getEnclosingElement();
        for (; o != null && (o.getKind().isClass() || o.getKind().isInterface()); o = o.getEnclosingElement()) if (o.getSimpleName().isEmpty()) return false;
        return o != null && o.getKind() == ElementKind.PACKAGE;
    }
    /** `Outer.Inner.name`, without the package. */
    static String qualified(Element e) {
        String n = e.getSimpleName().toString();
        for (Element o = e.getEnclosingElement(); o != null && (o.getKind().isClass() || o.getKind().isInterface()); o = o.getEnclosingElement()) if (!o.getSimpleName().isEmpty()) n = o.getSimpleName() + "." + n;
        return n;
    }
    static String kind(Element e) {
        return switch (e.getKind()) { case METHOD -> "method"; case INTERFACE, ANNOTATION_TYPE -> "interface"; case ENUM -> "enum"; case ENUM_CONSTANT -> "enum_member"; case FIELD -> "field"; default -> "class"; };
    }
}

// Command declared lists what the Go files named on its standard input declare at the top level of a file or in a type, as
// go/parser reads them: functions, methods, types, constants, variables, struct fields and interface methods.
//
//	go run ./declared <root> < files.txt > declared.json
//
// Output: JSON [{"path","line","col","name","qname","kind","start","end"}], columns counted from 0 in UTF-16 units.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"unicode/utf16"
)

type decl struct {
	Path  string `json:"path"`
	Line  int    `json:"line"`
	Col   int    `json:"col"`
	Name  string `json:"name"`
	Qname string `json:"qname"`
	Kind  string `json:"kind"`
	Start int    `json:"start"`
	End   int    `json:"end"`
}

func main() {
	out := []decl{}
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		rel := in.Text()
		src, err := os.ReadFile(filepath.Join(os.Args[1], rel))
		if err != nil {
			continue
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, rel, src, parser.SkipObjectResolution)
		if err != nil {
			continue
		}
		add := func(id *ast.Ident, owner, kind string, node ast.Node) {
			if id.Name == "_" {
				return
			}
			at := fset.PositionFor(id.Pos(), false)
			col := len(utf16.Encode([]rune(string(src[at.Offset-at.Column+1 : at.Offset]))))
			q := id.Name
			if owner != "" {
				q = owner + "." + q
			}
			out = append(out, decl{rel, at.Line, col, id.Name, q, kind, fset.PositionFor(node.Pos(), false).Line, fset.PositionFor(node.End(), false).Line})
		}
		for _, d := range file.Decls {
			switch d := d.(type) {
			case *ast.FuncDecl:
				if d.Recv != nil && len(d.Recv.List) > 0 {
					add(d.Name, receiver(d.Recv.List[0].Type), "method", d)
				} else {
					add(d.Name, "", "function", d)
				}
			case *ast.GenDecl:
				for _, s := range d.Specs {
					switch s := s.(type) {
					case *ast.TypeSpec:
						kind := "type"
						switch t := s.Type.(type) {
						case *ast.StructType:
							kind = "struct"
							for _, f := range t.Fields.List {
								for _, n := range f.Names {
									add(n, s.Name.Name, "field", f)
								}
							}
						case *ast.InterfaceType:
							kind = "interface"
							for _, f := range t.Methods.List {
								for _, n := range f.Names {
									add(n, s.Name.Name, "method", f)
								}
							}
						}
						add(s.Name, "", kind, s)
					case *ast.ValueSpec:
						kind := "variable"
						if d.Tok == token.CONST {
							kind = "constant"
						}
						for _, n := range s.Names {
							add(n, "", kind, s)
						}
					}
				}
			}
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func receiver(t ast.Expr) string {
	for {
		switch x := t.(type) {
		case *ast.StarExpr:
			t = x.X
		case *ast.ParenExpr:
			t = x.X
		case *ast.IndexExpr:
			t = x.X
		case *ast.IndexListExpr:
			t = x.X
		case *ast.Ident:
			return x.Name
		default:
			return ""
		}
	}
}

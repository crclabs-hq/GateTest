'use strict';

/**
 * Callee shapes for the Go interprocedural differential test. FIRE shapes return (or may return)
 * their argument: the prover without summaries reports the call, so a summary must not silence it.
 * QUIET shapes provably never return the tainted argument.
 */

const HEAD = 'package main\nimport ("net/http";"os/exec";"strings";"fmt";"database/sql";"bytes";"sort")\nvar db *sql.DB\nvar gvar string\ntype box struct{ v string }\nfunc set(p *string, s string) { *p = s }\nfunc (b *box) pick(s string) string { return s }\n';
const CALL = 'exec.Command("sh", "-c", pick(r.FormValue("c"))).Run()';
const src = (decl, call = CALL) => `${HEAD}${decl}\nfunc h(w http.ResponseWriter, r *http.Request) {\n${call}\n}\n`;
const fn = (body, sig = 'pick(s string) string') => src(`func ${sig} {\n${body}\n}`);

const FIRE = {
  identity: fn('return s'),
  concat: fn('return "ls " + s'),
  variadic: fn('return xs[0]', 'pick(xs ...string) string'),
  'variadic join': fn('return strings.Join(xs, " ")', 'pick(xs ...string) string'),
  'variadic constant return is not modelled': fn('return "ls"', 'pick(xs ...string) string'),
  'named result, bare return': fn('out = s\nreturn', 'pick(s string) (out string)'),
  'named result set by a deferred call': fn('defer set(&out, s)\nreturn "ls"', 'pick(s string) (out string)'),
  'deferred closure': fn('defer func() { out = s }()\nreturn "ls"', 'pick(s string) (out string)'),
  'strings.Builder': fn('var b strings.Builder\nb.WriteString(s)\nreturn b.String()'),
  'bytes.Buffer': fn('b := &bytes.Buffer{}\nb.WriteString(s)\nreturn b.String()'),
  Fprintf: fn('var b strings.Builder\nfmt.Fprintf(&b, "%s", s)\nreturn b.String()'),
  Sprintf: fn('return fmt.Sprintf("ls %s", s)'),
  'var with initialiser': fn('var o = s\nreturn o'),
  'typed var with initialiser': fn('var o string = s\nreturn o'),
  'var without initialiser': fn('var o string\no = s\nreturn o'),
  'var group': fn('var (\no = s\n)\nreturn o'),
  'field assignment': fn('var b box\nb.v = s\nreturn b.v'),
  'struct literal': fn('b := box{v: s}\nreturn b.v'),
  'slice assignment': fn('a := []string{"x"}\na[0] = s\nreturn a[0]'),
  'map assignment': fn('m := map[string]string{}\nm["k"] = s\nreturn m["k"]'),
  'pointer write': fn('o := "ls"\nset(&o, s)\nreturn o'),
  'pointer alias': fn('o := "ls"\np := &o\n*p = s\nreturn o'),
  'multi-assignment': fn('o, n := s, 1\n_ = n\nreturn o'),
  swap: fn('o := "ls"\no, s = s, o\nreturn o'),
  'compound assignment': fn('o := "ls "\no += s\nreturn o'),
  'loop-carried': fn('o := "ls"\nfor i := 0; i < 2; i++ {\ndefault_ := o\no = s\n_ = default_\n}\nreturn o'),
  range: fn('o := ""\nfor _, c := range []string{s} {\no = c\n}\nreturn o'),
  'range over argument': fn('o := ""\nfor _, c := range s {\no += string(c)\n}\nreturn o'),
  'labeled loop': fn('o := "ls"\nL:\nfor {\no = s\nbreak L\n}\nreturn o'),
  'labeled switch': fn('L:\nswitch s {\ncase "a":\nbreak L\ndefault:\nreturn s\n}\nreturn "ls"'),
  'labeled case returning after': fn('L:\nswitch s {\ncase "a":\nbreak L\n}\nreturn s'),
  goto: fn('o := "ls"\nif s == "" {\ngoto done\n}\no = s\ndone:\nreturn o'),
  'allow-list switch, then return': fn('switch s {\ncase "a":\nreturn s\n}\nreturn s'),
  'default returns the tag': fn('switch s {\ncase "a":\nreturn "a"\ndefault:\nreturn s\n}'),
  fallthrough: fn('switch s {\ndefault:\nfallthrough\ncase "a":\nreturn s\n}'),
  'tag reassigned in the case': fn('t := s\nswitch s {\ncase "a":\ns = t + "x"\nreturn s\n}\nreturn "ls"'),
  'nested switch on another tag': fn('switch s[0] {\ncase 1:\nswitch t {\ncase "a":\nreturn s\n}\n}\nreturn "ls"', 'pick(s string) string').replace('func pick(s string) string {', 'func pick(s string) string {\nt := "a"'),
  'switch on a non-literal case': fn('switch s {\ncase gvar:\nreturn s\n}\nreturn "ls"'),
  'tagless switch': fn('switch {\ncase s != "":\nreturn s\n}\nreturn "ls"'),
  'type switch': fn('switch v := s.(type) {\ncase string:\nreturn v\n}\nreturn "ls"', 'pick(s any) string'),
  'if initialiser': fn('if v := s; v != "" {\nreturn v\n}\nreturn "ls"'),
  closure: fn('f := func() string { return s }\nreturn f()'),
  'closure assigning the result': fn('o := "ls"\nfunc() { o = s }()\nreturn o'),
  global: fn('gvar = s\nreturn gvar'),
  'global shadowed in a block': fn('gvar = s\nif s != "" {\ngvar := "a"\n_ = gvar\n}\nreturn gvar'),
  'global shadowed in a header': fn('gvar = s\nif gvar := "a"; gvar != "" {\n_ = gvar\n}\nreturn gvar'),
  channel: fn('c := make(chan string, 1)\nc <- s\nreturn <-c'),
  select: fn('c := make(chan string, 1)\nc <- s\nselect {\ncase v := <-c:\nreturn v\n}'),
  goroutine: fn('o := "ls"\ngo set(&o, s)\nreturn o'),
  'multi-result': src('func pick(s string) (string, error) {\nreturn s, nil\n}', 'v, _ := pick(r.FormValue("c"))\nexec.Command("sh", "-c", v).Run()'),
  'error carries the argument': src('func pick(s string) (string, error) {\nreturn "", fmt.Errorf("bad %s", s)\n}', '_, v := pick(r.FormValue("c"))\nexec.Command("sh", "-c", v.Error()).Run()'),
  slicing: fn('return s[1:]'),
  conversion: fn('return string([]byte(s))'),
  'helper chain': src('func pick(s string) string { return id(s) }\nfunc id(x string) string { return x }'),
  recursion: fn('if s == "" {\nreturn "ls"\n}\nreturn pick(s[1:]) + s'),
  method: src('var bx box', 'exec.Command("sh", "-c", bx.pick(r.FormValue("c"))).Run()'),
  generic: fn('return s', 'pick[T any](s T) T'),
  'function-typed parameter': src('func pick(s string, f func(string) string) string { return f(s) }', 'exec.Command("sh", "-c", pick(r.FormValue("c"), strings.TrimSpace)).Run()'),
  'local closure shadows the package function': src('func pick(s string) string { return "ls" }', 'pick := func(s string) string { return s }\n' + CALL),
  'parameter shadows the package function': `${src('func pick(s string) string { return "ls" }', '')}func g(r *http.Request, pick func(string) string) {\n${CALL}\n}\n`,
  'var shadows the package function': src('func pick(s string) string { return "ls" }', 'var pick func(string) string = strings.TrimSpace\n' + CALL),
  'second argument returned': src('func pick(a string, b string) string { return b }', 'exec.Command("sh", "-c", pick("x", r.FormValue("c"))).Run()'),
  'spread argument list': src('func pick(a string, b string) string { return "ls" }\nfunc two(s string) (string, string) { return s, s }', 'exec.Command("sh", "-c", pick(two(r.FormValue("c")))).Run()'),
  'bracket literal in the body': fn('if s == "" {\nreturn "ls"\n}\nm := "}"\n_ = m\nreturn s'),
  'bracket literal closing an inner block': fn('if s == "" {\nm := "}"\n_ = m\nreturn "ls"\n}\nreturn s'),
  'global set by a helper, shadowed in a block': src('func setg(s string) { gvar = s }\nfunc pick(s string) string {\nsetg(s)\nif s != "" {\ngvar := "a"\n_ = gvar\n}\nreturn gvar\n}'),
  'global set by a helper, shadowed in a header': src('func setg(s string) { gvar = s }\nfunc pick(s string) string {\nsetg(s)\nif gvar := "a"; gvar != "" {\nsetg(s)\n}\nreturn gvar\n}'),
  'two results of one call': src('func two(s string) (string, string) { return s, s }\nfunc pick(s string) string {\n_, o := two(s)\nreturn o\n}'),
  'slice parameter filled through a call': src('func pick(a []string, s string) []string {\ncopy(a, []string{s})\nreturn a\n}', 'exec.Command("sh", "-c", strings.Join(pick(make([]string, 1), r.FormValue("c")), " ")).Run()'),
  'panic only': fn('panic(s)'),
  'duplicate (build-tagged) definition': src('func pick(s string) string { return "ls" }\nfunc pick(s string) string { return s }'),
  'sort callback': fn('xs := []string{s}\nsort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] })\nreturn xs[0]'),
  'db.Query through a Builder helper': src('func pick(s string) string {\nvar b strings.Builder\nb.WriteString(s)\nreturn b.String()\n}', 'db.Query("SELECT a FROM t WHERE a=" + pick(r.FormValue("c")))'),
};

const QUIET = {
  constant: fn('return "ls"'),
  'constant by branch': fn('if s == "a" {\nreturn "ls"\n}\nreturn "pwd"'),
  'constant local': fn('o := "ls"\nif s == "a" {\no = "pwd"\n}\nreturn o'),
  'constant var': fn('var o string\nswitch s {\ncase "a":\no = "ls"\ndefault:\no = "pwd"\n}\nreturn o'),
  'constant concat of locals': fn('a := "ls"\nb := a + " -l"\nreturn b'),
  'allow-list switch': fn('switch s {\ncase "ls", "pwd":\nreturn s\ndefault:\nreturn "true"\n}'),
  'allow-list switch, constant after': fn('switch s {\ncase "ls":\nreturn s\n}\nreturn "true"'),
  'labeled constant loop': fn('o := "ls"\nL:\nfor {\no = "pwd"\nbreak L\n}\nreturn o'),
  'the other argument is returned': src('func pick(a string, b string) string { return a }', 'exec.Command("sh", "-c", pick("ls", r.FormValue("c"))).Run()'),
  'a method of the same name does not matter': fn('return "ls"'),
  'db.Query through a constant helper': src('func pick(s string) string { return "name" }', 'db.Query("SELECT a FROM t ORDER BY " + pick(r.FormValue("c")))'),
};

// The advisory rule: a string parameter (not a proven source) formatted into SQL through a helper.
const advisory = (decl) => `${HEAD}${decl}\nfunc g(name string) {\ndb.Query("SELECT a FROM t WHERE a=" + q(name))\n}\n`;
const ADVISORY_FIRE = {
  quoted: advisory('func q(s string) string { return "`" + s + "`" }'),
  builder: advisory('func q(s string) string {\nvar b strings.Builder\nb.WriteString(s)\nreturn b.String()\n}'),
  replace: advisory('func q(s string) string { return strings.ReplaceAll(s, "a", "b") }'),
  variadic: advisory('func q(s ...string) string { return s[0] }'),
  'named result': advisory('func q(s string) (o string) {\no = s\nreturn\n}'),
};
const ADVISORY_QUIET = { constant: advisory('func q(s string) string { return "name" }') };

module.exports = { FIRE, QUIET, ADVISORY_FIRE, ADVISORY_QUIET };

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { tokenizeJava, scanJavaSource, scanJavaDirectory, JAVA_PROVER_RULES } = require('../src/core/java-ast-prover');

const rules = (src) => scanJavaSource(src, 'Sample.java').findings.map((f) => f.ruleId);

describe('Java AST lexer (`tokenizeJava`)', () => {
  it('handles line comments, Javadoc comments, strings, text blocks, chars, annotations, and nesting depths', () => {
    const src = [
      '/** Javadoc with "SELECT * FROM fake" and Runtime.getRuntime().exec(x) */',
      '@SuppressWarnings("unchecked")',
      'public class Demo {',
      '  // line comment with /* not a block */',
      '  char c = \'\\\'\';',
      '  String block = """',
      '      SELECT * FROM users',
      '      WHERE name = "alice"',
      '      """;',
      '  String escaped = "hello \\"world\\"";',
      '}',
    ].join('\n');

    const tokens = tokenizeJava(src);
    const ann = tokens.find((t) => t.type === 'annotation');
    assert.ok(ann);
    assert.equal(ann.value, '@SuppressWarnings');
    assert.equal(ann.line, 2);
    assert.equal(ann.braceDepth, 0);

    const ch = tokens.find((t) => t.type === 'char');
    assert.ok(ch);
    assert.equal(ch.line, 5);
    assert.equal(ch.braceDepth, 1);

    const tb = tokens.find((t) => t.type === 'string' && t.textBlock === true);
    assert.ok(tb);
    assert.equal(tb.line, 6);
    assert.match(tb.value, /SELECT \* FROM users/);

    const esc = tokens.find((t) => t.type === 'string' && t.value.includes('hello'));
    assert.ok(esc);
    assert.equal(esc.line, 10);
    assert.equal(esc.textBlock, false);

    // Comments must not emit fake findings
    assert.deepEqual(rules(src), []);
  });
});

describe('JAVA_PROVER_RULES metadata', () => {
  it('exports all 5 frozen BLOCKED rules with CWEs', () => {
    assert.ok(Object.isFrozen(JAVA_PROVER_RULES));
    assert.equal(JAVA_PROVER_RULES.length, 5);
    assert.deepEqual(
      JAVA_PROVER_RULES.map((r) => [r.ruleId, r.cwe, r.status]),
      [
        ['java-sql-injection', 'CWE-89', 'BLOCKED'],
        ['java-command-injection', 'CWE-78', 'BLOCKED'],
        ['java-xxe-unsafe-parser', 'CWE-611', 'BLOCKED'],
        ['java-unsafe-deserialization', 'CWE-502', 'BLOCKED'],
        ['java-path-traversal', 'CWE-22', 'BLOCKED'],
      ],
    );
  });
});

describe('Rule 1: java-sql-injection (CWE-89) control pairs', () => {
  it('flags direct concatenation, String.format, text block concat, createNativeQuery, and jdbcTemplate.query', () => {
    const direct = `
      class Repo {
        void find(Statement stmt, String userId) throws Exception {
          stmt.executeQuery("SELECT * FROM users WHERE id = '" + userId + "'");
        }
      }`;
    assert.deepEqual(rules(direct), ['java-sql-injection']);

    const formatted = `
      class Repo {
        void update(Statement stmt, String name) throws Exception {
          String sql = String.format("UPDATE users SET active = 0 WHERE name = '%s'", name);
          stmt.executeUpdate(sql);
        }
      }`;
    assert.deepEqual(rules(formatted), ['java-sql-injection']);

    const textBlock = `
      class Repo {
        void query(EntityManager em, String orgId) {
          String q = """
              SELECT * FROM accounts
              WHERE org_id = '""" + orgId + "'";
          em.createNativeQuery(q);
        }
      }`;
    assert.deepEqual(rules(textBlock), ['java-sql-injection']);

    const jdbc = `
      class Repo {
        void list(JdbcTemplate jdbcTemplate, String role) {
          jdbcTemplate.query("SELECT id FROM members WHERE role = '" + role + "'", mapper);
        }
      }`;
    assert.deepEqual(rules(jdbc), ['java-sql-injection']);
  });

  it('allows PreparedStatement, pure constant queries, comments, and string literals', () => {
    const safe = `
      /**
       * Example: stmt.executeQuery("SELECT * FROM users WHERE id = " + userId);
       */
      class SafeRepo {
        void find(Connection conn, Statement stmt, String userId) throws Exception {
          PreparedStatement ps = conn.prepareStatement("SELECT * FROM users WHERE id = ?");
          ps.setString(1, userId);
          ps.executeQuery();
          stmt.executeQuery("SELECT id, email FROM users WHERE active = 1");
          String example = "stmt.executeQuery(\\"SELECT * FROM users WHERE id = \\" + userId)";
        }
      }`;
    const res = scanJavaSource(safe, 'SafeRepo.java');
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 2: java-command-injection (CWE-78) control pairs', () => {
  it('flags Runtime.exec with non-literal command and shell-backed ProcessBuilder', () => {
    const rtConcat = `
      class Runner {
        void ping(String host) throws Exception {
          Runtime.getRuntime().exec("ping -c 1 " + host);
        }
      }`;
    assert.deepEqual(rules(rtConcat), ['java-command-injection']);

    const pbShell = `
      class Runner {
        void run(String arg) throws Exception {
          new ProcessBuilder("bash", "-c", "ls " + arg).start();
        }
      }`;
    assert.deepEqual(rules(pbShell), ['java-command-injection']);

    const pbCmd = `
      class Runner {
        void runWin(String cmd) throws Exception {
          new ProcessBuilder("cmd", "/c", cmd).start();
        }
      }`;
    assert.deepEqual(rules(pbCmd), ['java-command-injection']);
  });

  it('allows ProcessBuilder with constant literal args and no shell interpreter', () => {
    const safe = `
      class SafeRunner {
        void status() throws Exception {
          // Runtime.getRuntime().exec("sh -c " + user);
          ProcessBuilder pb = new ProcessBuilder("git", "status");
          pb.start();
          Runtime.getRuntime().exec("hostname");
        }
      }`;
    assert.deepEqual(rules(safe), []);
  });
});

describe('Rule 3: java-xxe-unsafe-parser (CWE-611) control pairs', () => {
  it('flags unhardened DocumentBuilderFactory, SAXParserFactory, and XMLInputFactory', () => {
    const dbf = `
      class XmlLoader {
        void parse(InputStream in) throws Exception {
          DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
          dbf.newDocumentBuilder().parse(in);
        }
      }`;
    assert.deepEqual(rules(dbf), ['java-xxe-unsafe-parser']);

    const sax = `
      class XmlLoader {
        void parse() throws Exception {
          SAXParserFactory spf = SAXParserFactory.newInstance();
          spf.newSAXParser();
        }
      }`;
    assert.deepEqual(rules(sax), ['java-xxe-unsafe-parser']);

    const stax = `
      class XmlLoader {
        void parse(InputStream in) throws Exception {
          XMLInputFactory xif = XMLInputFactory.newInstance();
          xif.createXMLStreamReader(in);
        }
      }`;
    assert.deepEqual(rules(stax), ['java-xxe-unsafe-parser']);

    const dbfFalse = `
      class XmlLoader {
        void parse(InputStream in) throws Exception {
          DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
          dbf.setFeature("http://apache.org/xml/features/disallow-doctype-decl", false);
          dbf.newDocumentBuilder().parse(in);
        }
      }`;
    assert.deepEqual(rules(dbfFalse), ['java-xxe-unsafe-parser']);
  });

  it('allows hardened DocumentBuilderFactory and XMLInputFactory configurations', () => {
    const safe = `
      class SafeXmlLoader {
        void parseDom(InputStream in) throws Exception {
          DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
          dbf.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
          dbf.newDocumentBuilder().parse(in);
        }
        void parseStax(InputStream in) throws Exception {
          XMLInputFactory xif = XMLInputFactory.newInstance();
          xif.setProperty(XMLInputFactory.IS_SUPPORTING_EXTERNAL_ENTITIES, false);
          xif.createXMLStreamReader(in);
        }
      }`;
    assert.deepEqual(rules(safe), []);
  });
});

describe('Rule 4: java-unsafe-deserialization (CWE-502) control pairs', () => {
  it('flags ObjectInputStream.readObject without ObjectInputFilter or resolveClass', () => {
    const unsafe = `
      class Deserializer {
        Object decode(InputStream raw) throws Exception {
          ObjectInputStream ois = new ObjectInputStream(raw);
          return ois.readObject();
        }
      }`;
    assert.deepEqual(rules(unsafe), ['java-unsafe-deserialization']);

    // Filter set AFTER readObject is too late
    const tooLate = `
      class Deserializer {
        Object decode(InputStream raw) throws Exception {
          ObjectInputStream ois = new ObjectInputStream(raw);
          Object obj = ois.readObject();
          ois.setObjectInputFilter(ObjectInputFilter.Config.createFilter("com.acme.Safe;*!*"));
          return obj;
        }
      }`;
    assert.deepEqual(rules(tooLate), ['java-unsafe-deserialization']);
  });

  it('allows ObjectInputStream hardened with setObjectInputFilter or resolveClass override', () => {
    const safeFilter = `
      class SafeDeserializer {
        Object decode(InputStream raw) throws Exception {
          ObjectInputStream ois = new ObjectInputStream(raw);
          ois.setObjectInputFilter(ObjectInputFilter.Config.createFilter("com.acme.Dto;!*"));
          return ois.readObject();
        }
      }`;
    assert.deepEqual(rules(safeFilter), []);

    const safeAnon = `
      class SafeAnonDeserializer {
        Object decode(InputStream raw) throws Exception {
          ObjectInputStream ois = new ObjectInputStream(raw) {
            @Override
            protected Class<?> resolveClass(ObjectStreamClass desc) throws IOException, ClassNotFoundException {
              if (!desc.getName().equals("com.acme.Dto")) throw new InvalidClassException(desc.getName());
              return super.resolveClass(desc);
            }
          };
          return ois.readObject();
        }
      }`;
    assert.deepEqual(rules(safeAnon), []);
  });
});

describe('Rule 5: java-path-traversal (CWE-22) control pairs', () => {
  it('flags Paths.get, Path.of, new File, and resolve() passed to file I/O without normalize + startsWith', () => {
    const pathsGet = `
      class Storage {
        String load(String base, String userInput) throws Exception {
          Path p = Paths.get(base, userInput);
          return Files.readString(p);
        }
      }`;
    assert.deepEqual(rules(pathsGet), ['java-path-traversal']);

    const newFile = `
      class Storage {
        void read(String base, String name) throws Exception {
          File f = new File(base, name);
          new FileInputStream(f);
        }
      }`;
    assert.deepEqual(rules(newFile), ['java-path-traversal']);

    const normalizeOnly = `
      class Storage {
        String load(Path base, String name) throws Exception {
          Path p = Path.of(base.toString(), name).normalize();
          return Files.readString(p);
        }
      }`;
    assert.deepEqual(rules(normalizeOnly), ['java-path-traversal']);
  });

  it('allows normalized path guarded by startsWith() before file I/O and constant paths', () => {
    const safe = `
      class SafeStorage {
        String load(Path base, String name) throws Exception {
          Path p = base.resolve(name).normalize();
          if (!p.startsWith(base)) throw new SecurityException("traversal");
          return Files.readString(p);
        }
        String loadConst() throws Exception {
          Path p = Path.of("/opt/app", "config.properties");
          return Files.readString(p);
        }
      }`;
    assert.deepEqual(rules(safe), []);
  });
});

describe('scanJavaDirectory: WALK_EXCLUDES and O_NOFOLLOW symlink escape refusal', () => {
  it('scans valid Java files, skips excluded build/target dirs, and refuses symlinks escaping root', (t) => {
    const dir = makeTempDir('gt-java-dir-');
    const outside = makeTempDir('gt-java-outside-');
    t.after(() => {
      removeTempDir(dir);
      removeTempDir(outside);
    });

    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'target'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'Vuln.java'), [
      'class Vuln {',
      '  void q(Statement s, String id) throws Exception {',
      '    s.executeQuery("SELECT * FROM t WHERE id = " + id);',
      '  }',
      '}',
    ].join('\n'));
    // Must be skipped via WALK_EXCLUDES (`target`)
    fs.writeFileSync(path.join(dir, 'target', 'Ignored.java'), [
      'class Ignored {',
      '  void run(String c) throws Exception { Runtime.getRuntime().exec(c); }',
      '}',
    ].join('\n'));

    const secretJava = path.join(outside, 'Secret.java');
    fs.writeFileSync(secretJava, 'class Secret { void f(String c) throws Exception { Runtime.getRuntime().exec(c); } }');
    fs.symlinkSync(secretJava, path.join(dir, 'src', 'EscapeLink.java'));

    const res = scanJavaDirectory(dir);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.filesScanned, 1);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, 'java-sql-injection');
    assert.equal(res.findings[0].file, 'src/Vuln.java');
    assert.ok(res.notChecked.some((n) => n.path === 'src/EscapeLink.java' && /O_NOFOLLOW|symlink/i.test(n.reason)));

    const missing = scanJavaDirectory(path.join(dir, 'does-not-exist'));
    assert.equal(missing.status, 'NOT CHECKED');
    assert.equal(missing.ok, false);
  });
});

describe('Linear-time O(n) 1 MB stress test', () => {
  it('lexes and scans a 1 MB Java file in strictly under 500 ms', () => {
    const methodBlock = [
      '  public void safeMethod(Connection conn, String id) throws Exception {',
      '    /* block comment with padding and "SELECT * FROM noise" */',
      '    PreparedStatement ps = conn.prepareStatement("SELECT id FROM items WHERE id = ?");',
      '    ps.setString(1, id);',
      '    ps.executeQuery();',
      '  }',
    ].join('\n') + '\n';
    const repeatCount = Math.ceil((1024 * 1024) / methodBlock.length);
    const bigSrc = `public class BigService {\n${methodBlock.repeat(repeatCount)}}\n`;
    assert.ok(Buffer.byteLength(bigSrc, 'utf8') >= 1024 * 1024);

    const t0 = performance.now();
    const res = scanJavaSource(bigSrc, 'BigService.java');
    const elapsedMs = performance.now() - t0;

    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
    assert.ok(elapsedMs < 500, `Expected < 500 ms for 1 MB scan, took ${elapsedMs.toFixed(1)} ms`);
  });
});

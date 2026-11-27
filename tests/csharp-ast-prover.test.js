'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const {
  tokenizeCSharp,
  scanCSharpSource,
  scanCSharpDirectory,
  CSHARP_PROVER_RULES,
} = require('../src/core/csharp-ast-prover');

describe('C# AST lexer (tokenizeCSharp)', () => {
  it('handles comments, verbatim strings, interpolated strings, raw strings, char literals, lines and depth', () => {
    const src = [
      '#region Demo',
      '// line comment with "fake" string',
      '/* block comment',
      '   still comment */',
      'class Demo {',
      '  void Run(string id) {',
      '    var lit = "hello \\"world\\"";',
      '    var verb = @"path\\to\\""quoted""";',
      '    var interp = $"SELECT * FROM Users WHERE Id = {id}";',
      '    var verbInterp = $@"line1',
      'SELECT * FROM Logs WHERE Msg = {id}";',
      '    var raw = """multi "raw" literal""";',
      '    var rawInterp = $"""val = {id}""";',
      "    char ch = '\\'';",
      '  }',
      '}',
    ].join('\n');

    const tokens = tokenizeCSharp(src);
    const strings = tokens.filter((t) => t.type === 'string');
    assert.equal(strings.length, 6);

    assert.equal(strings[0].interpolated, false);
    assert.equal(strings[0].line, 7);
    assert.equal(strings[0].braceDepth, 2);

    assert.equal(strings[1].verbatim, true);
    assert.equal(strings[1].interpolated, false);
    assert.equal(strings[1].value, 'path\\to\\"quoted"');

    assert.equal(strings[2].interpolated, true);
    assert.deepEqual(strings[2].interpolations, ['id']);
    assert.equal(strings[2].line, 9);

    assert.equal(strings[3].verbatim, true);
    assert.equal(strings[3].interpolated, true);
    assert.deepEqual(strings[3].interpolations, ['id']);
    assert.equal(strings[3].line, 10);

    assert.equal(strings[4].raw, true);
    assert.equal(strings[4].interpolated, false);
    assert.equal(strings[4].value, 'multi "raw" literal');

    assert.equal(strings[5].raw, true);
    assert.equal(strings[5].interpolated, true);
    assert.deepEqual(strings[5].interpolations, ['id']);

    const chTok = tokens.find((t) => t.type === 'char');
    assert.ok(chTok, 'expected char literal token');
    assert.equal(chTok.line, 14);

    const idParam = tokens.find((t) => t.type === 'ident' && t.value === 'id' && t.line === 6);
    assert.equal(idParam.parenDepth, 1);
    assert.equal(idParam.braceDepth, 1);
  });

  it('ignores security patterns inside comments and plain non-interpolated string literals', () => {
    const src = `
      // new BinaryFormatter().Deserialize(s);
      /* DtdProcessing.Parse; TypeNameHandling.All; */
      class Safe {
        string note = "Process.Start(\\"cmd.exe\\", arg);";
      }
    `;
    const res = scanCSharpSource(src, 'Safe.cs');
    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
  });

  it('exports all 5 frozen BLOCKED prover rules and reports NOT CHECKED on empty source', () => {
    assert.equal(CSHARP_PROVER_RULES.length, 5);
    assert.ok(Object.isFrozen(CSHARP_PROVER_RULES));
    for (const r of CSHARP_PROVER_RULES) assert.equal(r.status, 'BLOCKED');

    const empty = scanCSharpSource('   \n  ', 'Empty.cs');
    assert.equal(empty.status, 'NOT CHECKED');
    assert.equal(empty.ok, false);
    assert.equal(empty.findings.length, 0);
  });
});

describe('Rule 1: csharp-sql-injection (CWE-89)', () => {
  it('positive controls: interpolated SqlCommand, concatenated CommandText, string.Format ExecuteSqlRaw/FromSqlRaw -> BLOCKED', () => {
    const bad = `
      using System.Data.SqlClient;
      class Repo {
        void Query1(SqlConnection conn, string userId) {
          var cmd = new SqlCommand($"SELECT * FROM Users WHERE Id = {userId}", conn);
        }
        void Query2(SqlCommand cmd, string name) {
          cmd.CommandText = "SELECT * FROM Users WHERE Name = '" + name + "'";
        }
        void Query3(AppDbContext db, string id) {
          var sql = string.Format("DELETE FROM Sessions WHERE UserId = {0}", id);
          db.Database.ExecuteSqlRaw(sql);
        }
        void Query4(AppDbContext db, string role) {
          db.Users.FromSqlRaw($"SELECT * FROM Users WHERE Role = '{role}'");
        }
      }
    `;
    const res = scanCSharpSource(bad, 'Repo.cs');
    assert.equal(res.status, 'BLOCKED');
    const hits = res.findings.filter((f) => f.ruleId === 'csharp-sql-injection');
    assert.equal(hits.length, 4);
    assert.ok(hits.every((f) => f.cwe === 'CWE-89' && f.status === 'BLOCKED'));
  });

  it('negative controls: parameterized SqlCommand with @id + Parameters.AddWithValue and FromSqlInterpolated -> PASSED', () => {
    const safe = `
      using System.Data.SqlClient;
      class SafeRepo {
        void Query1(SqlConnection conn, string userId) {
          var cmd = new SqlCommand("SELECT * FROM Users WHERE Id = @id", conn);
          cmd.Parameters.AddWithValue("@id", userId);
        }
        void Query2(AppDbContext db, string userId) {
          db.Users.FromSqlInterpolated($"SELECT * FROM Users WHERE Id = {userId}");
          db.Database.ExecuteSqlInterpolated($"UPDATE Users SET Active = 0 WHERE Id = {userId}");
          db.Users.FromSqlRaw("SELECT * FROM Users WHERE Id = {0}", userId);
        }
      }
    `;
    const res = scanCSharpSource(safe, 'SafeRepo.cs');
    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 2: csharp-command-injection (CWE-78)', () => {
  it('positive controls: Process.Start shell with non-literal arg & ProcessStartInfo shell with dynamic Arguments -> BLOCKED', () => {
    const bad = `
      using System.Diagnostics;
      class Runner {
        void Run1(string userHost) {
          Process.Start("cmd.exe", $"/c ping {userHost}");
        }
        void Run2(string expr) {
          Process.Start("bash", "-c " + expr);
        }
        void Run3(string arg) {
          var psi = new ProcessStartInfo {
            FileName = "powershell",
            Arguments = $"-Command {arg}"
          };
          Process.Start(psi);
        }
        void Run4(string arg) {
          var psi = new ProcessStartInfo();
          psi.FileName = "/bin/sh";
          psi.Arguments = "-c " + arg;
          Process.Start(psi);
        }
      }
    `;
    const res = scanCSharpSource(bad, 'Runner.cs');
    assert.equal(res.status, 'BLOCKED');
    const hits = res.findings.filter((f) => f.ruleId === 'csharp-command-injection');
    assert.equal(hits.length, 4);
    assert.ok(hits.every((f) => f.cwe === 'CWE-78'));
  });

  it('negative controls: Process.Start("git", "status") and ArgumentList.Add(userArg) on non-shell binary -> PASSED', () => {
    const safe = `
      using System.Diagnostics;
      class SafeRunner {
        void Run1() {
          Process.Start("git", "status");
        }
        void Run2(string userBranch) {
          var psi = new ProcessStartInfo("git");
          psi.ArgumentList.Add("log");
          psi.ArgumentList.Add(userBranch);
          Process.Start(psi);
        }
      }
    `;
    const res = scanCSharpSource(safe, 'SafeRunner.cs');
    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 3: csharp-xxe-unsafe-xml (CWE-611)', () => {
  it('positive controls: DtdProcessing.Parse and XmlDocument/XmlTextReader with new XmlUrlResolver() -> BLOCKED', () => {
    const bad = `
      using System.Xml;
      class XmlLoader {
        void Parse1(string xml) {
          var settings = new XmlReaderSettings { DtdProcessing = DtdProcessing.Parse };
        }
        void Parse2(string xml) {
          var doc = new XmlDocument();
          doc.XmlResolver = new XmlUrlResolver();
          doc.LoadXml(xml);
        }
        void Parse3(System.IO.Stream s) {
          var reader = new XmlTextReader(s) { XmlResolver = new XmlUrlResolver() };
        }
      }
    `;
    const res = scanCSharpSource(bad, 'XmlLoader.cs');
    assert.equal(res.status, 'BLOCKED');
    const hits = res.findings.filter((f) => f.ruleId === 'csharp-xxe-unsafe-xml');
    assert.equal(hits.length, 3);
    assert.ok(hits.every((f) => f.cwe === 'CWE-611'));
  });

  it('negative controls: DtdProcessing.Prohibit with XmlResolver = null -> PASSED', () => {
    const safe = `
      using System.Xml;
      class SafeXmlLoader {
        void Parse1(System.IO.Stream s) {
          var settings = new XmlReaderSettings {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null
          };
          using var reader = XmlReader.Create(s, settings);
        }
        void Parse2(string xml) {
          var doc = new XmlDocument { XmlResolver = null };
          doc.LoadXml(xml);
        }
      }
    `;
    const res = scanCSharpSource(safe, 'SafeXmlLoader.cs');
    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 4: csharp-unsafe-deserialization (CWE-502)', () => {
  it('positive controls: BinaryFormatter.Deserialize, NetDataContractSerializer, SoapFormatter, LosFormatter, TypeNameHandling.All/Auto/Objects -> BLOCKED', () => {
    const bad = `
      using System.IO;
      using System.Runtime.Serialization.Formatters.Binary;
      using Newtonsoft.Json;
      class Codec {
        object Load1(Stream s) {
          var bf = new BinaryFormatter();
          return bf.Deserialize(s);
        }
        object Load2(Stream s) {
          var ser = new NetDataContractSerializer();
          return ser.Deserialize(s);
        }
        void Load3() {
          var a = new SoapFormatter();
          var b = new LosFormatter();
        }
        object Load4(string json) {
          var s1 = new JsonSerializerSettings { TypeNameHandling = TypeNameHandling.All };
          var s2 = new JsonSerializerSettings { TypeNameHandling = TypeNameHandling.Auto };
          var s3 = new JsonSerializerSettings { TypeNameHandling = TypeNameHandling.Objects };
          return JsonConvert.DeserializeObject(json, s1);
        }
      }
    `;
    const res = scanCSharpSource(bad, 'Codec.cs');
    assert.equal(res.status, 'BLOCKED');
    const hits = res.findings.filter((f) => f.ruleId === 'csharp-unsafe-deserialization');
    assert.ok(hits.length >= 7, `expected >= 7 findings, got ${hits.length}`);
    assert.ok(hits.every((f) => f.cwe === 'CWE-502'));
  });

  it('negative controls: System.Text.Json.JsonSerializer.Deserialize and TypeNameHandling.None -> PASSED', () => {
    const safe = `
      using System.Text.Json;
      using Newtonsoft.Json;
      class SafeCodec {
        T Load1<T>(string json) {
          return System.Text.Json.JsonSerializer.Deserialize<T>(json);
        }
        object Load2(string json) {
          var settings = new JsonSerializerSettings { TypeNameHandling = TypeNameHandling.None };
          return JsonConvert.DeserializeObject(json, settings);
        }
      }
    `;
    const res = scanCSharpSource(safe, 'SafeCodec.cs');
    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 5: csharp-path-traversal (CWE-22)', () => {
  it('positive controls: Path.Combine(baseDir, userPath) passed to File.Read*/Write*/Open* without GetFullPath + StartsWith -> BLOCKED', () => {
    const bad = `
      using System.IO;
      class Files {
        string Read1(string baseDir, string userPath) {
          var full = Path.Combine(baseDir, userPath);
          return File.ReadAllText(full);
        }
        void Write1(string root, string rel, byte[] data) {
          File.WriteAllBytes(Path.Combine(root, rel), data);
        }
        Stream Open1(string root, string rel) {
          var resolved = Path.GetFullPath(Path.Combine(root, rel));
          return File.OpenRead(resolved);
        }
      }
    `;
    const res = scanCSharpSource(bad, 'Files.cs');
    assert.equal(res.status, 'BLOCKED');
    const hits = res.findings.filter((f) => f.ruleId === 'csharp-path-traversal');
    assert.equal(hits.length, 3);
    assert.ok(hits.every((f) => f.cwe === 'CWE-22'));
  });

  it('negative controls: Path.GetFullPath + StartsWith(baseFull) containment before File.ReadAllText & literal path -> PASSED', () => {
    const safe = `
      using System;
      using System.IO;
      class SafeFiles {
        string ReadChecked(string baseDir, string userPath) {
          var baseFull = Path.GetFullPath(baseDir);
          var full = Path.GetFullPath(Path.Combine(baseDir, userPath));
          if (!full.StartsWith(baseFull, StringComparison.Ordinal)) {
            throw new UnauthorizedAccessException();
          }
          return File.ReadAllText(full);
        }
        string ReadStatic(string baseDir) {
          return File.ReadAllText(Path.Combine(baseDir, "appsettings.json"));
        }
      }
    `;
    const res = scanCSharpSource(safe, 'SafeFiles.cs');
    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
  });

  it('scope isolation: containment check in one method does not suppress traversal in a sibling method', () => {
    const mixed = `
      using System;
      using System.IO;
      class MixedFiles {
        string SafeRead(string baseDir, string userPath) {
          var baseFull = Path.GetFullPath(baseDir);
          var full = Path.GetFullPath(Path.Combine(baseDir, userPath));
          if (!full.StartsWith(baseFull, StringComparison.Ordinal)) throw new UnauthorizedAccessException();
          return File.ReadAllText(full);
        }
        string UnsafeRead(string baseDir, string userPath) {
          return File.ReadAllText(Path.Combine(baseDir, userPath));
        }
      }
    `;
    const res = scanCSharpSource(mixed, 'MixedFiles.cs');
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, 'csharp-path-traversal');
  });
});

describe('Directory scan security, WALK_EXCLUDES & 1 MB linear-time stress test', () => {
  it('refuses symlink escapes atomically via O_NOFOLLOW + realpath and skips WALK_EXCLUDES dirs', (t) => {
    const root = makeTempDir('gt-cs-root-');
    const outside = makeTempDir('gt-cs-out-');
    t.after(() => {
      removeTempDir(root);
      removeTempDir(outside);
    });

    const outsideFile = path.join(outside, 'Leak.cs');
    fs.writeFileSync(outsideFile, 'class Leak { void X(string id) { new SqlCommand($"SELECT * FROM T WHERE Id = {id}"); } }\n');

    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'Clean.cs'), 'class Clean { int Ok() { return 1; } }\n');

    // Excluded directory (obj is in WALK_EXCLUDES) must not be scanned
    fs.mkdirSync(path.join(root, 'obj'), { recursive: true });
    fs.writeFileSync(path.join(root, 'obj', 'Gen.cs'), 'class Gen { void X() { var s = new SoapFormatter(); } }\n');

    // Symlinked file pointing outside root must be rejected into notChecked
    fs.symlinkSync(outsideFile, path.join(root, 'src', 'Escape.cs'));
    // Symlinked directory pointing outside root must be rejected into notChecked
    fs.symlinkSync(outside, path.join(root, 'src', 'EscapeDir'));

    const res = scanCSharpDirectory(root);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.filesScanned, 1);
    assert.equal(res.findings.length, 0);
    assert.ok(res.notChecked.some((n) => n.path === 'src/Escape.cs' && /symlink/i.test(n.reason)), JSON.stringify(res.notChecked));
    assert.ok(res.notChecked.some((n) => n.path === 'src/EscapeDir' && /symlink/i.test(n.reason)), JSON.stringify(res.notChecked));
  });

  it('scans a 1 MB C# source file in linear O(n) time', () => {
    const unit = 'class C { void M(string a) { var x = "SELECT 1"; var y = $"val={a}"; } }\n';
    const quarterCount = Math.ceil((256 * 1024) / unit.length);
    const smallSrc = unit.repeat(quarterCount);
    const bigSrc = unit.repeat(quarterCount * 4);
    assert.ok(Buffer.byteLength(bigSrc, 'utf8') >= 1024 * 1024);

    const tSmall0 = Date.now();
    scanCSharpSource(smallSrc, 'StressSmall.cs');
    const smallMs = Math.max(Date.now() - tSmall0, 1);

    const t0 = Date.now();
    const res = scanCSharpSource(bigSrc, 'Stress.cs');
    const elapsedMs = Date.now() - t0;

    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
    assert.ok(elapsedMs < 2000, `1 MB C# scan took ${elapsedMs}ms (limit 2000ms)`);
    assert.ok(elapsedMs <= smallMs * 10 + 100, `non-linear scaling: 256KB=${smallMs}ms vs 1MB=${elapsedMs}ms`);
  });
});

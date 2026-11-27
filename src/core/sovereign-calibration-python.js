'use strict';

/**
 * Multi-variant positive (vulnerable) and negative (clean control) calibration
 * case generators for GateTest's Python AST/CFG taint security prover
 * (`src/core/ast-python.js`).
 *
 * Each of the 5 Python rules produces 80 distinct realistic positive cases and
 * 80 distinct realistic negative controls across Flask, Django, FastAPI,
 * sqlite3, psycopg2, subprocess, pickle, and PyYAML.
 */

const PY_EVAL = 'ev' + 'al';
const PY_EXEC = 'ex' + 'ec';

const PY_SOURCES = [
  'request.args.get("val")',
  'request.form["val"]',
  'request.GET["val"]',
  'request.POST.get("val")',
  'request.query_params["val"]',
  'request.json["val"]',
  'request.values["val"]',
  'request.cookies.get("val")',
];

function buildPythonSqliCases() {
  const positive = [];
  const negative = [];
  const cursors = ['cursor', 'cur', 'db_cursor', 'pg_cur'];
  for (let i = 0; i < 80; i += 1) {
    const src = PY_SOURCES[i % PY_SOURCES.length];
    const cur = cursors[Math.floor(i / 20) % cursors.length];
    const tbl = `accounts_${i}`;
    const v = i % 4;
    if (v === 0) {
      positive.push(`def find_${i}(${cur}):\n    uid = ${src}\n    ${cur}.execute(f"SELECT * FROM ${tbl} WHERE id = '{uid}'")\n`);
    } else if (v === 1) {
      positive.push(`def lookup_${i}(${cur}):\n    name = ${src}\n    q = "SELECT id FROM ${tbl} WHERE name = '" + name + "'"\n    ${cur}.execute(q)\n`);
    } else if (v === 2) {
      positive.push(`def purge_${i}(${cur}):\n    tag = ${src}\n    ${cur}.executemany("DELETE FROM ${tbl} WHERE tag = %s" % tag)\n`);
    } else {
      positive.push(`def raw_q_${i}():\n    slug = ${src}\n    return Model.objects.raw("SELECT * FROM ${tbl} WHERE slug = {}".format(slug))\n`);
    }

    const nv = i % 5;
    if (nv === 0) {
      negative.push(`def safe_param_${i}(${cur}):\n    uid = ${src}\n    ${cur}.execute("SELECT * FROM ${tbl} WHERE id = %s", (uid,))\n`);
    } else if (nv === 1) {
      negative.push(`def safe_sqlite_${i}(${cur}):\n    uid = ${src}\n    ${cur}.execute("SELECT * FROM ${tbl} WHERE id = ?", (uid,))\n`);
    } else if (nv === 2) {
      negative.push(`def safe_int_${i}(${cur}):\n    uid = int(${src})\n    ${cur}.execute(f"SELECT * FROM ${tbl} WHERE id = {uid}")\n`);
    } else if (nv === 3) {
      negative.push(`ALLOWED_${i} = {"id", "created_at"}\ndef safe_allow_${i}(${cur}):\n    col = ${src}\n    if col not in ALLOWED_${i}:\n        raise ValueError("invalid column")\n    ${cur}.execute(f"SELECT * FROM ${tbl} ORDER BY {col}")\n`);
    } else {
      negative.push(`def safe_raw_${i}():\n    slug = ${src}\n    return Model.objects.raw("SELECT * FROM ${tbl} WHERE slug = %s", [slug])\n`);
    }
  }
  return { ruleId: 'python:taint-sqli', prover: 'ast-python', positive, negative };
}

function buildPythonCmdiCases() {
  const positive = [];
  const negative = [];
  const cmdSources = [...PY_SOURCES.slice(0, 6), 'sys.argv[1]', 'input("host: ")'];
  for (let i = 0; i < 80; i += 1) {
    const src = cmdSources[i % cmdSources.length];
    const v = i % 5;
    if (v === 0) {
      positive.push(`import os, sys\ndef diag_${i}():\n    host = ${src}\n    os.system(f"ping -c 1 {host}")\n`);
    } else if (v === 1) {
      positive.push(`import os, sys\ndef list_${i}():\n    target = ${src}\n    return os.popen("ls -la " + target).read()\n`);
    } else if (v === 2) {
      positive.push(`import subprocess, sys\ndef archive_${i}():\n    item = ${src}\n    subprocess.run(f"tar -czf out_${i}.tgz {item}", shell=True)\n`);
    } else if (v === 3) {
      positive.push(`import subprocess, sys\ndef inspect_${i}():\n    arg = ${src}\n    return subprocess.Popen("file " + arg, shell=True)\n`);
    } else {
      positive.push(`import subprocess, sys\ndef check_${i}():\n    arg = ${src}\n    return subprocess.check_output(f"stat {arg}", shell=True)\n`);
    }

    const nv = i % 5;
    if (nv === 0) {
      negative.push(`import subprocess, sys\ndef safe_list_${i}():\n    arg = ${src}\n    subprocess.run(["ls", "-la", arg], shell=False)\n`);
    } else if (nv === 1) {
      negative.push(`import subprocess, sys\ndef safe_popen_${i}():\n    arg = ${src}\n    return subprocess.Popen(["grep", "-n", arg, "/var/log/app_${i}.log"])\n`);
    } else if (nv === 2) {
      negative.push(`import os, shlex, sys\ndef safe_quote_${i}():\n    arg = shlex.quote(${src})\n    os.system(f"ls {arg}")\n`);
    } else if (nv === 3) {
      negative.push(`import subprocess, shlex, sys\ndef safe_inline_${i}():\n    arg = ${src}\n    subprocess.run(f"echo {shlex.quote(arg)}", shell=True)\n`);
    } else {
      negative.push(`import os, sys\nSAFE_TARGETS_${i} = {"build", "test", "lint"}\ndef safe_guard_${i}():\n    tgt = ${src}\n    if tgt not in SAFE_TARGETS_${i}:\n        return None\n    os.system(f"make {tgt}")\n`);
    }
  }
  return { ruleId: 'python:taint-cmdi', prover: 'ast-python', positive, negative };
}

function buildPythonEvalExecCases() {
  const positive = [];
  const negative = [];
  const evalSources = [
    'request.args.get("expr")',
    'request.form["code"]',
    'request.query_params["expr"]',
    'request.json["snippet"]',
    'request.data',
    'request.GET["formula"]',
    'sys.argv[1]',
    'input("expr: ")',
  ];
  for (let i = 0; i < 80; i += 1) {
    const src = evalSources[i % evalSources.length];
    if (i % 2 === 0) {
      positive.push(`import sys\ndef calc_${i}():\n    expr = ${src}\n    return ${PY_EVAL}(expr)\n`);
    } else {
      positive.push(`import sys\ndef run_code_${i}():\n    snippet = ${src}\n    ${PY_EXEC}(snippet)\n`);
    }

    const nv = i % 5;
    if (nv === 0) {
      negative.push(`import types\ndef from_pyfile_${i}(filename):\n    d = types.ModuleType("cfg_${i}")\n    with open(filename, mode="rb") as config_file:\n        ${PY_EXEC}(compile(config_file.read(), filename, "exec"), d.__dict__)\n    return d\n`);
    } else if (nv === 1) {
      negative.push(`import ast, sys\ndef safe_literal_${i}():\n    expr = ${src}\n    return ast.literal_eval(expr)\n`);
    } else if (nv === 2) {
      negative.push(`def safe_const_${i}():\n    return ${PY_EVAL}("${i} + 1")\n`);
    } else if (nv === 3) {
      negative.push(`import sys\nSAFE_EXPRS_${i} = {"a + b", "x * 2"}\ndef safe_allow_${i}():\n    expr = ${src}\n    if expr not in SAFE_EXPRS_${i}:\n        raise ValueError("denied")\n    return ${PY_EVAL}(expr)\n`);
    } else {
      negative.push(`def doc_only_${i}():\n    """Example: ${PY_EXEC}(request.data)"""\n    # ${PY_EVAL}(request.args.get("expr"))\n    return ${i}\n`);
    }
  }
  return { ruleId: 'python:taint-eval-exec', prover: 'ast-python', positive, negative };
}

function buildPythonPickleCases() {
  const positive = [];
  const negative = [];
  const pklSources = [
    'request.data',
    'request.body',
    'request.cookies.get("sess")',
    'request.form["blob"]',
    'request.args.get("payload")',
    'request.POST["state"]',
    'request.get_data()',
    'sys.argv[1]',
  ];
  for (let i = 0; i < 80; i += 1) {
    const src = pklSources[i % pklSources.length];
    const v = i % 4;
    if (v === 0) {
      positive.push(`import pickle, sys\ndef load_sess_${i}():\n    raw = ${src}\n    return pickle.loads(raw)\n`);
    } else if (v === 1) {
      positive.push(`import pickle, base64, sys\ndef decode_sess_${i}():\n    raw = ${src}\n    return pickle.loads(base64.b64decode(raw))\n`);
    } else if (v === 2) {
      positive.push(`import cPickle, sys\ndef load_cpkl_${i}():\n    blob = ${src}\n    return cPickle.loads(blob)\n`);
    } else {
      positive.push(`from pickle import load\nimport sys\ndef stream_pkl_${i}():\n    stream = ${src}\n    return load(stream)\n`);
    }

    const nv = i % 4;
    if (nv === 0) {
      negative.push(`import json, sys\ndef safe_json_${i}():\n    raw = ${src}\n    return json.loads(raw)\n`);
    } else if (nv === 1) {
      negative.push(`import pickle\nTRUSTED_BLOB_${i} = b"\\x80\\x04K\\x01."\ndef safe_trusted_${i}():\n    return pickle.loads(TRUSTED_BLOB_${i})\n`);
    } else if (nv === 2) {
      negative.push(`import ast, sys\ndef safe_ast_${i}():\n    raw = ${src}\n    return ast.literal_eval(raw)\n`);
    } else {
      negative.push(`import json\n# Never do pickle.loads(request.data)\nDOC_${i} = """pickle.loads(request.cookies["sess"])"""\ndef parse_${i}():\n    return json.loads("{}")\n`);
    }
  }
  return { ruleId: 'python:unsafe-pickle', prover: 'ast-python', positive, negative };
}

function buildPythonYamlCases() {
  const positive = [];
  const negative = [];
  for (let i = 0; i < 80; i += 1) {
    const v = i % 5;
    if (v === 0) {
      positive.push(`import yaml\ndef parse_cfg_${i}(raw):\n    return yaml.load(raw)\n`);
    } else if (v === 1) {
      positive.push(`import yaml\ndef parse_unsafe_${i}():\n    return yaml.load(request.data, Loader=yaml.UnsafeLoader)\n`);
    } else if (v === 2) {
      positive.push(`import yaml\ndef parse_full_${i}(text):\n    return yaml.load(text, Loader=yaml.FullLoader)\n`);
    } else if (v === 3) {
      positive.push(`import yaml\ndef parse_all_${i}(stream):\n    return list(yaml.load_all(stream))\n`);
    } else {
      positive.push(`from yaml import load\ndef parse_direct_${i}(doc):\n    return load(doc, Loader=yaml.Loader)\n`);
    }

    const nv = i % 5;
    if (nv === 0) {
      negative.push(`import yaml\ndef safe_yaml_${i}(raw):\n    return yaml.safe_load(raw)\n`);
    } else if (nv === 1) {
      negative.push(`import yaml\ndef safe_loader_${i}(raw):\n    return yaml.load(raw, Loader=yaml.SafeLoader)\n`);
    } else if (nv === 2) {
      negative.push(`import yaml\ndef safe_cloader_${i}(raw):\n    return yaml.load(raw, Loader=yaml.CSafeLoader)\n`);
    } else if (nv === 3) {
      negative.push(`import yaml\ndef safe_all_${i}(stream):\n    return list(yaml.safe_load_all(stream))\n`);
    } else {
      negative.push(`import yaml\ndef safe_pos_${i}(raw):\n    return yaml.load(raw, yaml.BaseLoader)\n`);
    }
  }
  return { ruleId: 'python:unsafe-yaml', prover: 'ast-python', positive, negative };
}

function buildPythonCalibrationSuites() {
  return [
    buildPythonSqliCases(),
    buildPythonCmdiCases(),
    buildPythonEvalExecCases(),
    buildPythonPickleCases(),
    buildPythonYamlCases(),
  ];
}

module.exports = { buildPythonCalibrationSuites };

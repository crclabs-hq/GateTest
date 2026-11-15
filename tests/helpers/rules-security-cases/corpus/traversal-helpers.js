const H=(body,extra='')=>`const fs = require('fs');\nconst path = require('path');\nconst root = '/data';\n${extra}\napp.get('/f', (req, res) => {\n${body}\n});\n`;
const SINK=`  fs.readFile('/data/' + req.query.name, cb);`;
const C=[]; const add=(id,exp,body,note,extra,ext)=>C.push({id,exp,src:H(body,extra),note,ext});
// (a) name/helper exemptions: expect FIRE (guard proves nothing)
add('n01','F',`  if (!isString(req.query.name)) { return res.sendStatus(400); }\n${SINK}`,'type predicate isString');
add('n02','F',`  if (!validateLater(req.query.name)) { return res.sendStatus(400); }\n${SINK}`,'validateLater returns its input',`function validateLater(x){ return x; }`);
add('n03','F',`  if (!alwaysTrue(req.query.name)) { return res.sendStatus(400); }\n${SINK}`,'predicate always true',`const alwaysTrue = () => true;`);
add('n04','F',`  if (typeof req.query.name !== 'string') { return res.sendStatus(400); }\n${SINK}`,'typeof');
add('n05','F',`  if (!sanitizeForLog(req.query.name)) { return res.sendStatus(400); }\n${SINK}`,'sanitizeForLog');
add('n06','F',`  const ok = isString(req.query.name);\n  if (!ok) { return res.sendStatus(400); }\n${SINK}`,'check variable holding isString');
add('n07','F',`  if (isString(req.query.name)) {\n    fs.readFile('/data/' + req.query.name, cb);\n  }`,'sink inside accepting helper body');
add('n08','F',`  if (!exists(req.query.name)) { return res.sendStatus(404); }\n${SINK}`,'exists() predicate');
add('n09','F',`  if (!isNonEmpty(req.query.name)) return;\n${SINK}`,'isNonEmpty single-line');
add('n10','F',`  if (!req.query.name) { return res.sendStatus(400); }\n${SINK}`,'truthiness');
add('n11','F',`  if (!lookup(req.query.name)) { return res.sendStatus(400); }\n${SINK}`,'lookup() returns anything');
add('n12','F',`  if (!validatePath(req.query.name)) { return res.sendStatus(400); }\n${SINK}`,'validatePath (could be real, unprovable)',`function validatePath(p){ return true; }`);
// (d) polarity: Q = valid guard
add('d01','Q',`  if (allowed.includes(req.query.name) === false) { return res.sendStatus(400); }\n${SINK}`,'includes === false');
add('d02','Q',`  if (!(req.query.name in ALLOWED)) { return res.sendStatus(400); }\n${SINK}`,'!(x in ALLOWED)','const ALLOWED = {a:1};');
add('d03','Q',`  if (!(req.query.name.startsWith(root) && !req.query.name.includes('..'))) { return res.sendStatus(400); }\n${SINK}`,'De Morgan');
add('d04','Q',`  req.query.name.startsWith(root) || abort(res);\n${SINK}`,'|| abort');
add('d05','Q',`  if (req.query.name.includes('..') === true) { return res.sendStatus(400); }\n${SINK}`,'=== true deny');
add('d06','Q',`  if (req.query.name.includes('..')) { return next(new Error('bad')); }\n${SINK}`,'return next(err)');
add('d07','Q',`  if (!ALLOWED.has(req.query.name)) return next(err);\n${SINK}`,'Set.has return next','const ALLOWED = new Set(["a"]);');
add('d08','F',`  if (allowed.includes(req.query.name) === true) { return res.sendStatus(400); }\n${SINK}`,'exits when allowed (inverted ===true)');
add('d09','F',`  if (req.query.name in ALLOWED) { return res.sendStatus(400); }\n${SINK}`,'exits when in ALLOWED','const ALLOWED = {a:1};');
add('d10','F',`  if (!(req.query.name.includes('..'))) { return res.sendStatus(400); }\n${SINK}`,'inverted deny double paren');
add('d11','F',`  if (req.query.name.startsWith(root) || other) { return res.sendStatus(400); }\n${SINK}`,'inverted startsWith with ||');
add('d12','Q',`  if (!req.query.name.startsWith(root)) { return res.sendStatus(403); }\n${SINK}`,'plain');
add('d13','Q',`  if (!req.query.name.startsWith(root) && !isAdmin) { return res.sendStatus(403); }\n${SINK}`,'&&: admin bypass -> guard NOT complete (FIRE expected)');
// d13 is actually vulnerable for admin; mark F
C[C.length-1].exp='F';
add('d14','F',`  if (req.query.name.includes('..') && strict) { return res.sendStatus(400); }\n${SINK}`,'&& strict flag: guard conditional');
add('d15','F',`  if (req.query.name.includes('..') || req.query.name.includes('~')) { log(); }\n${SINK}`,'compound no exit');
add('d16','Q',`  if (!ok(req.query.name.startsWith(root))) { return res.sendStatus(403); }\n${SINK}`,'wrapped');
// (f) alias order
add('f01','F',`  let n = req.query.name;\n  if (n.includes('..')) { return res.sendStatus(400); }\n  for (const k of ks) { n = req.query.other; }\n  fs.readFile('/data/' + req.query.other, cb);`,'alias reassigned in loop');
add('f02','F',`  let n = req.query.name;\n  if (n.includes('..')) { return res.sendStatus(400); }\n  if (x) { n = req.query.name2; }\n  fs.readFile('/data/' + req.query.name2, cb);`,'alias reassigned in conditional');
add('f03','F',`  let n = req.query.name;\n  if (n.includes('..')) { return res.sendStatus(400); }\n  n = decodeURIComponent(n);\n  fs.readFile('/data/' + req.query.name + n, cb);`,'alias reassigned/decoded after guard, raw also used');
add('f04','F',`  let n = String(req.query.name);\n  n = req.query.other;\n  if (n.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + req.query.name, cb);`,'alias reassigned BEFORE guard to other value; raw name unguarded');
add('f05','Q',`  let n = req.query.name;\n  n = n.trim();\n  if (n.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + req.query.name, cb);`,'alias trimmed then guarded');
add('f06','F',`  const n = req.query.name;\n  if (n.includes('..')) { return res.sendStatus(400); }\n  function later(){ n2 = req.query.x; }\n  fs.readFile('/data/' + req.query.x, cb);`,'guard on name, sink on x');
// (g) misc guard shapes
add('g01','F',`  if (req.query.name.includes('..')) { return; }\n  req.query.name = req.query.other;\n  fs.readFile('/data/' + req.query.name, cb);`,'raw reassigned after guard');
add('g02','F',`  if (req.query.name.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + unescape(req.query.name), cb);`,'unescape after');
add('g03','F',`  if (req.query.name.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + decodeURI(req.query.name), cb);`,'decodeURI after');
add('g04','F',`  if (req.query.name.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + Buffer.from(req.query.name, 'base64').toString(), cb);`,'base64 decode after');
add('g05','F',`  if (req.query.name.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + req.query.name.replace(/%2e/gi, '.'), cb);`,'replace re-introduces dots');
add('g06','F',`  if (req.query.name.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + JSON.parse(req.query.name), cb);`,'JSON.parse after');
add('g07','F',`  if (req.query.name.includes('..')) { return res.sendStatus(400); }\n  fs.readFile('/data/' + req.query.name.split(',').join('/'), cb);`,'split/join after guard (benign) -- dots checked');
C[C.length-1].exp='Q';
module.exports=C;

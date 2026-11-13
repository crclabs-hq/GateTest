const C=[]; const add=(id,exp,body,note)=>C.push({id,exp,src:`app.post('/set', (req, res) => {\n  const target = {};\n${body}\n});\n`,note});
add('w01','F',`  if (req.body.a === '__proto__' || req.body.b === '__proto__') return;\n  target[req.body.a][req.body.b] = req.body.value;`,'two-level, __proto__-only on both keys: constructor.prototype.x open');
add('w02','Q',`  if (['__proto__','constructor','prototype'].includes(req.body.a) || ['__proto__','constructor','prototype'].includes(req.body.b)) return;\n  target[req.body.a][req.body.b] = req.body.value;`,'full denylist both');
add('w03','F',`  if (req.body.b === '__proto__') return;\n  target[req.body.a][req.body.b] = req.body.value;`,'only second key guarded, first open (constructor)');
module.exports=C;

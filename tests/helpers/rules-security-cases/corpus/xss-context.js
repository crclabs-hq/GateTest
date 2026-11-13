const C=[]; const add=(id,exp,body,note,ext)=>C.push({id,exp,src:`const express = require('express');\nconst app = express();\nfunction escapeHtml(s){return s;}\napp.get('/x', (req, res) => {\n${body}\n});\n`,note,ext});
// (b) partial inline escape
add('r01','F',`  res.send('<a href="' + req.query.x.replace(/</g, '&lt;') + '">go</a>');`,'< only, attribute context');
add('r02','F',`  res.send('<p>' + req.query.x.replace(/>/g, '&gt;') + '</p>');`,'> only, text');
add('r03','Q',`  res.send('<p>' + req.query.x.replace(/</g, '&lt;') + '</p>');`,'< only, text context (builder decision: clean)');
add('r04','F',`  res.send('<a href="' + req.query.x.replace(/&/g, '&amp;') + '">go</a>');`,'& only');
add('r05','F',`  res.send('<p>' + req.query.x.replace(/</g, '') + '</p>');`,'< removed');
add('r06','F',`  res.send('<p>' + req.query.x.replace(/</g, '<') + '</p>');`,'< replaced by itself');
add('r07','F',`  res.send('<p>' + req.query.x.replace('<', '&lt;') + '</p>');`,'string pattern replaces FIRST < only');
add('r08','F',`  res.send('<script>var a="' + req.query.x.replace(/</g, '&lt;') + '"</script>');`,'script string context: " breaks out');
add('r09','F',`  res.send('<p onclick=' + req.query.x.replace(/</g, '&lt;') + '>x</p>');`,'unquoted attribute');
// (c) text/plain scoping
add('c01','Q',`  res.type('text/plain');\n  res.send('<p>' + req.query.q);`,'type text/plain earlier');
add('c02','F',`  if (flag) { res.type('text/plain'); }\n  res.send('<p>' + req.query.q);`,'text/plain only in a branch');
add('c03','F',`  res.type('text/plain');\n  res.type('html');\n  res.send('<p>' + req.query.q);`,'reset to html after');
add('c04','F',`  other.type('text/plain');\n  res.send('<p>' + req.query.q);`,'different object');
add('c05','F',`  res.setHeader('Content-Type', 'text/plain');\n  res.setHeader('Content-Type', 'text/html');\n  res.send('<p>' + req.query.q);`,'reset header to html');
add('c06','F',`  res.type('text/plain');\n  res.send('ok');\n});\napp.get('/y', (req, res) => {\n  res.send('<p>' + req.query.q);`,'plain in a PREVIOUS handler');
add('c07','F',`  res.set('Content-Type', 'text/html');\n  res.send('<p>' + req.query.q);`,'html explicit');
add('c08','F',`  res.type('text/plain');\n  setTimeout(() => { res.type('text/html'); res.send('<p>' + req.query.q); }, 0);`,'html set in callback after plain');
// escaper whole-operand
add('r10','F',`  res.send('<p>' + escapeHtml(a, req.query.q));`,'escaper 2nd arg');
add('r11','F',`  res.send('<p>' + escapeHtml(a) + req.query.q);`,'escaped other value + raw');
add('r12','F',`  res.send('<p>' + (escapeHtml(a) || req.query.q));`,'escaper || raw');
add('r13','F',`  res.send('<p>' + (req.query.q || escapeHtml(a)));`,'raw || escaper');
add('r14','F',`  res.send('<p>' + (flag ? escapeHtml(req.query.q) : req.query.q));`,'ternary raw branch');
add('r15','F',`  res.send('<p>' + escapeHtml(req.query.q).toString().concat(req.query.r));`,'chain adds raw');
add('r16','Q',`  res.send('<p>' + escapeHtml(req.query.q).toUpperCase());`,'method on escaped');
add('r17','F',`  res.send('<p>' + _.escape(req.query.q).replace(/&amp;/g, '&'));`,'un-escape after');
add('r18','F',`  res.send('<p>' + Number(req.query.q) + req.query.r);`,'numeric + raw');
add('r19','F',`  res.send('<p>' + Boolean(req.query.q) + '</p>' + escape);`,'noise');
C[C.length-1].exp='Q';
module.exports=C;

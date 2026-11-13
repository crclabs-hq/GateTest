const C=[]; const add=(id,exp,body,note,ext)=>C.push({id,exp,src:`const express = require('express');\nfunction escapeHtml(s){return s;}\napp.get('/x', (req, res) => {\n${body}\n});\n`,note,ext});
add('z01','F',`  res.send('<p>' + format(escapeHtml(a), req.query.q));`,'escaper on other arg of enclosing call');
add('z02','F',`  res.send('<p>' + escapeHtml(a, req.query.q));`,'escaper called with 2nd arg tainted');
add('z03','F',`  res.send('<p>' + escapeHtml(a) + '</p>' + (req.query.q));`,'trailing paren operand');
add('z04','F',"  res.send(`<p>${escapeHtml(a)}</p>` + req.query.b);",'template + raw concat');
add('z05','F',`  res.send('<p>' + req.query.q.toString());`,'toString');
module.exports=C;

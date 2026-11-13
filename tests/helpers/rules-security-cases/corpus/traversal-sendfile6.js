const C=[];const add=(id,exp,src,note)=>C.push({id,exp,src:`const path=require('path');\napp.get('/f', (req, res) => {\n${src}\n});\n`,note});
add('sg01','F',"  const root = req.query.dir;\n  res.sendFile(req.query.name, { root });",'shorthand root is a request alias');
add('sg02','F',"  const { dir: root } = req.query;\n  res.sendFile(req.query.name, { root });",'destructured request root');
add('sg03','F',"  res.sendFile(req.query.name, { root: userRoot });",'free identifier root');
module.exports=C;

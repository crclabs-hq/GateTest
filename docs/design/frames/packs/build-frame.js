'use strict';

/**
 * Builds the /packs design frame (DESIGN.md section 0, rule 4) from the generated
 * pack catalog and the measured specimens, so the frame shows real data, not copy.
 *   node docs/design/frames/packs/build-frame.js  ->  docs/design/frames/packs/frame.html
 * Screenshots at 1440 and 390 sit next to it (shot-1440.png, shot-390.png).
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = read('website/app/data/pack-catalog.json').packs;
const specimens = read('website/app/data/pack-specimens.json');

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const SELECTED = 'ai-app-rescue';
const MARK = { PASSED: 'pass', BLOCKED: 'found', ADVISORY: 'warn', 'NOT CHECKED': 'ring' };
const WORD = { PASSED: 'Passed', BLOCKED: 'Blocked', ADVISORY: 'Advisory', 'NOT CHECKED': 'Not checked' };

function verdictDetail(s) {
  if (s.verdict === 'BLOCKED') return `${s.blocking} blocking`;
  if (s.verdict === 'ADVISORY') return `${s.advisory} to review`;
  if (s.verdict === 'NOT CHECKED') return `${s.notChecked} not read`;
  return 'nothing found';
}

function specimenRows(id) {
  return (specimens.specimens[id] || []).map((s) => `
          <tr>
            <th scope="row"><a href="${esc(s.url)}">${esc(s.repo)}</a></th>
            <td><span class="mark ${MARK[s.verdict]}" aria-hidden="true"></span><span class="${s.verdict === 'BLOCKED' ? 'found-ink' : ''}">${WORD[s.verdict]}</span><span class="sub">${esc(verdictDetail(s))}</span></td>
            <td class="num">${s.filesRead}</td>
            <td class="num">${s.seconds.toFixed(1)} s</td>
          </tr>`).join('');
}

function sampleBlock(id) {
  const row = (specimens.specimens[id] || []).find((r) => Array.isArray(r.sample) && r.sample.length);
  if (!row) return '';
  const x = row.sample[0];
  return `
        <h3 class="tried">From the report on ${esc(row.repo)}</h3>
        <pre class="sarif"><code>{
  "ruleId": "${esc(x.ruleId)}",
  "level": "${esc(x.level)}",
  "location": "${esc(x.path)}:${x.line}",
  "message": "${esc(x.message)}",
  "policyBasis": "${esc(x.basis || '')}"
}</code></pre>
        <p class="note">Quoted from the SARIF 2.1.0 output. It is advisory because this rule's precision has not been measured on enough unseen code to let it block.</p>`;
}

function plate(p) {
  return `
      <article class="plate" aria-labelledby="pk-${p.id}">
        <h2 id="pk-${p.id}" class="plate-title">${esc(p.name)}</h2>
        <p class="plate-body">${esc(p.description)}</p>
        <dl class="facts">
          <div><dt>Reads</dt><dd>${p.inputs.map((x) => `<span class="chip">${esc(x)}</span>`).join('')}</dd></div>
          <div><dt>Hands you</dt><dd>${p.reports.map((x) => `<span class="chip">${esc(x)}</span>`).join('')}</dd></div>
          <div><dt>Runs</dt><dd>On your machine. ${p.ruleCount} checks. Nothing is sent anywhere.</dd></div>
        </dl>
        <h3 class="tried">Rules</h3>
        <table class="rules">
          <tbody>${(p.rules || []).map((r) => `
            <tr><th scope="row"><code>${esc(r.id)}</code></th><td>${esc(r.title)}${r.cwe ? ` <span class="cwe">${esc(r.cwe)}</span>` : ''}</td></tr>`).join('')}
          </tbody>
        </table>
        <h3 class="tried">Run it</h3>
        <pre class="cli"><code>gatetest-audit ./your-repo --profile=${esc(p.id)} \\
  --format=sarif,html --out-dir=./report \\
  --attest --key=release.pem</code></pre>
        <dl class="exits">
          <div><dt><code>0</code></dt><dd>Passed or advisory: nothing proven blocks the release</dd></div>
          <div><dt><code>1</code></dt><dd>Blocked by a rule whose measured precision is at least 0.95</dd></div>
          <div><dt><code>2</code></dt><dd>Not checked: an input could not be read, and the report names it</dd></div>
        </dl>
        <p class="note">No network calls during the run. With <code>--attest</code> the verdict is signed as a DSSE v1 envelope with Ed25519, verifiable offline.</p>
        ${sampleBlock(p.id)}
        <h3 class="tried">Tried on public code</h3>
        <table class="specimens">
          <thead><tr><th scope="col">Repository</th><th scope="col">Answer</th><th scope="col" class="num">Files</th><th scope="col" class="num">Time</th></tr></thead>
          <tbody>${specimenRows(p.id)}
          </tbody>
        </table>
        <p class="measured">Run on ${new Date(specimens.measuredAt).toUTCString().slice(5, 16)} against each repository at a pinned commit.</p>
        <a class="btn-blue" href="mailto:support@gatetest.io?subject=${encodeURIComponent(p.name)}">Ask about this audit</a>
      </article>`;
}

const measured = catalog.filter((p) => (specimens.specimens[p.id] || []).length > 0);
const sel = measured.find((p) => p.id === SELECTED);

const situations = measured.map((p) => `
        <li${p.id === SELECTED ? ' class="on" aria-current="true"' : ''}>
          <button type="button"><span class="dot" aria-hidden="true"></span><span class="say">${esc(p.situation)}</span><span class="cat">${esc(p.category)}</span></button>
          ${p.id === SELECTED ? `<div class="inline-plate">${plate(p)}</div>` : ''}
        </li>`).join('');

const html = fs.readFileSync(path.join(__dirname, 'frame.template.html'), 'utf8')
  .replace('{{SITUATIONS}}', situations)
  .replace('{{PLATE}}', plate(sel))
  .replace('{{COUNT}}', String(measured.length));

fs.writeFileSync(path.join(__dirname, 'frame.html'), html);
process.stdout.write(`frame.html: ${measured.length} measured packs, selected ${SELECTED}\n`);

# Attribution

`ground-truth.sample.json` reproduces the SHAPE of the ground-truth files of the
RealVuln Benchmark (Kolega.ai, https://github.com/kolega-ai/Real-Vuln-Benchmark,
Apache License 2.0, read at commit d376b96b64337de19e01e17a51ddb2f54814f432).
Entries `s-001` and `s-002` are shortened from `lets-be-bad-guys-001` and
`lets-be-bad-guys-002` of that repository (file, location and CWE lists copied;
descriptions, CVSS and evidence dropped). The other entries, the repository
metadata and the malformed row `s-bad` were written for these tests and are not
RealVuln data. The repository URL and commit are placeholders.

The pinned framework is fetched at run time into the lab cache by
`scripts/answer-key-precision.js --dataset realvuln-v3`; its text is not
vendored here. Licensed under the Apache License, Version 2.0; you may obtain a
copy at http://www.apache.org/licenses/LICENSE-2.0.

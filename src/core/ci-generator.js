/**
 * CI/CD config generator — writes a pipeline with GateTest wired in, for
 * every host in src/core/ci-templates (the one list). `gatetest --ci-init
 * <host>` calls this; the checked-in copies under templates/ci/ are the
 * same bytes (scripts/generate-ci-templates.js, tests/ci-templates.test.js).
 *
 * It never overwrites a file that differs from what it would write. Until
 * 2026-10-15 it did, silently: `--ci-init gitlab` in a repository with its
 * own `.gitlab-ci.yml` replaced the customer's whole pipeline and printed
 * "CI config generated".
 */

const fs = require('fs');
const path = require('path');
const { CI_HOST_IDS, ciHost } = require('./ci-templates');

/** @typedef {'written'|'unchanged'} CiWriteStatus */

class CiGenerator {
  constructor(projectRoot) {
    this.projectRoot = projectRoot;
  }

  /**
   * @param {string} type  a host id from CI_HOST_IDS
   * @returns {{ outPath: string, status: CiWriteStatus }}
   */
  generate(type) {
    const host = ciHost(type);
    if (!host) {
      throw new Error(`Unknown CI type: ${type}. Supported: ${CI_HOST_IDS.join(', ')}`);
    }
    const outPath = path.join(this.projectRoot, ...host.path.split('/'));
    const content = host.render();
    if (fs.existsSync(outPath)) {
      if (fs.readFileSync(outPath, 'utf8') === content) return { outPath, status: 'unchanged' };
      throw new Error(
        `${host.path} already exists and differs from the ${host.label} pipeline GateTest writes, `
        + 'so it was left untouched. Move or delete it and run --ci-init again, or run '
        + `--ci-init ${host.id} --project <an empty directory> and copy the jobs you want into yours.`,
      );
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content);
    return { outPath, status: 'written' };
  }
}

module.exports = { CiGenerator };

/**
 * Dockerfile Module — container security + hygiene scanner.
 *
 * Finds every Dockerfile in the repo and flags the classic mistakes:
 *   - running as root (missing USER directive)
 *   - using :latest tags (non-reproducible builds)
 *   - curl | sh pipelines (supply-chain risk)
 *   - ADD for remote URLs where COPY + explicit download would be safer
 *   - secrets baked into layers
 *   - apt without --no-install-recommends
 *   - apt without cache cleanup (layer bloat)
 *   - pip install without --no-cache-dir
 *   - multiple RUN apt-get update chains (stale cache bug)
 *
 * Zero dependencies, zero network. Pattern + heuristic only.
 *
 * TODO(gluecron): when Gluecron ships a container-build bridge API we can
 * also lint the built image layers themselves; for now Dockerfile-only.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const {
  parseDockerfileAst,
  isRootUser,
  runCommandText,
  detectEnvArgSecrets,
  detectRunSecrets,
} = require('../core/ast-dockerfile');
const { isReleasePinned, declaredVars } = require('../core/dockerfile-release-pin');

const DOCKERFILE_PATTERN = /^(Dockerfile(\..+)?|.*\.[Dd]ockerfile)$/;

const APT_NO_RECOMMENDS_CONF_RE = /APT::Install-Recommends\s*(?:=\s*["']?(?:false|0)["']?|["'](?:false|0)["'])/i;
const APT_CONF_PATH_RE = /\/etc\/apt\/apt\.conf(?:\.d)?(?=$|[\s"'/;|&)])/;

class DockerfileModule extends BaseModule {
  constructor() {
    super('dockerfile', 'Dockerfile Security — root user, :latest tags, curl|sh, apt hygiene, secrets-in-layers, cache bloat');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const dockerfiles = this._findDockerfiles(projectRoot);

    if (dockerfiles.length === 0) {
      result.addCheck('dockerfile:no-files', true, {
        severity: 'info',
        message: 'No Dockerfiles found — skipping',
      });
      return;
    }

    result.addCheck('dockerfile:scanning', true, {
      severity: 'info',
      message: `Scanning ${dockerfiles.length} Dockerfile(s)`,
    });

    let totalIssues = 0;
    for (const file of dockerfiles) {
      totalIssues += this._checkDockerfile(file, projectRoot, result);
    }

    result.addCheck('dockerfile:summary', true, {
      severity: 'info',
      message: `Dockerfile scan: ${dockerfiles.length} file(s), ${totalIssues} issue(s)`,
    });
  }

  _findDockerfiles(projectRoot) {
    // Shared walk replaced a private readdir sweep so --diff scans shrink the
    // file set (KI #104). `Dockerfile` has no extension, so collect '*' and
    // pick by basename — the directory sweep itself costs the same either way.
    return this._collectFiles(projectRoot, ['*'])
      .filter((full) => DOCKERFILE_PATTERN.test(path.basename(full)));
  }

  _checkDockerfile(file, projectRoot, result) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch (err) {
      return err ? 0 : 0;
    }

    const rel = repoRelative(projectRoot, file);
    const ast = parseDockerfileAst(content);
    const vars = declaredVars(content);
    let issues = 0;
    const aptUpdates = [];

    const finalStage = ast.stages.length > 0 ? ast.stages[ast.stages.length - 1] : null;

    for (const stage of ast.stages) {
      issues += this._checkFromStage(stage, rel, result);

      let stageAptNoRecommends = false;
      for (const inst of stage.instructions) {
        if (inst.type === 'RUN') {
          const cmd = runCommandText(inst);
          if (APT_NO_RECOMMENDS_CONF_RE.test(cmd) && APT_CONF_PATH_RE.test(cmd)) {
            stageAptNoRecommends = true;
          }
          issues += this._checkRun(cmd, rel, inst.startLine, aptUpdates, result, vars, inst.flags, { aptNoRecommends: stageAptNoRecommends });
        } else if (inst.type === 'COPY') {
          const copyText = [inst.raw || '', inst.rawArgs || '', inst.heredoc || ''].join('\n');
          if (APT_NO_RECOMMENDS_CONF_RE.test(copyText) && APT_CONF_PATH_RE.test(copyText)) {
            stageAptNoRecommends = true;
          }
        } else if (inst.type === 'ADD') {
          issues += this._checkAdd(inst, rel, inst.startLine, result);
        } else if (inst.type === 'ENV' || inst.type === 'ARG') {
          issues += this._checkEnvArgSecrets(inst, rel, inst.startLine, result);
        }
      }
    }

    // Check top-level ARG instructions before the first FROM for hardcoded secrets.
    for (const inst of ast.instructions) {
      if (inst.type === 'FROM') break;
      if (inst.type === 'ARG') {
        issues += this._checkEnvArgSecrets(inst, rel, inst.startLine, result);
      }
    }

    // Final stage determines the runtime user of the shipped image.
    // Report explicit USER root/0 only when the final runtime stage still ends as root
    // (skipping intermediate builder stages and temporary USER root -> USER app drops).
    if (finalStage && isRootUser(finalStage.effectiveUser) && finalStage.explicitRootUsers.length > 0) {
      const lastRootHit = finalStage.explicitRootUsers[finalStage.explicitRootUsers.length - 1];
      result.addCheck(`dockerfile:root-user:${rel}:${lastRootHit.line}`, false, {
        severity: 'warning',
        file: rel,
        line: lastRootHit.line,
        message: `Dockerfile explicitly switches to root (USER ${lastRootHit.user}) — use an unprivileged user`,
        suggestion: 'RUN groupadd -r app && useradd -r -g app app; USER app',
      });
      issues += 1;
    }

    if (finalStage && !finalStage.hasNonRootBase && (!finalStage.effectiveUser || isRootUser(finalStage.effectiveUser))) {
      result.addCheck(`dockerfile:no-user:${rel}`, false, {
        severity: 'warning',
        file: rel,
        line: finalStage.fromLine,
        message: `${rel} final stage${finalStage.alias ? ` (${finalStage.alias})` : ''} runs as root — never switches to a non-root user`,
        suggestion: 'Add `RUN useradd -r app && USER app` (or equivalent) before CMD/ENTRYPOINT in the final stage.',
      });
      issues += 1;
    }

    if (aptUpdates.length > 1) {
      result.addCheck(`dockerfile:apt-split:${rel}`, false, {
        severity: 'warning',
        file: rel,
        line: aptUpdates[0],
        message: `Multiple separate RUN apt-get update calls — stale-cache bug risk; chain update + install in ONE layer`,
        suggestion: 'RUN apt-get update && apt-get install -y --no-install-recommends <pkgs> && rm -rf /var/lib/apt/lists/*',
      });
      issues += 1;
    }

    return issues;
  }

  _checkFromStage(stage, rel, result) {
    // Stage referencing an earlier stage alias in a multi-stage build.
    if (stage.parentStage) return 0;

    const image = stage.resolvedImage;
    if (!image || image.toLowerCase() === 'scratch') return 0;

    // Unresolved build-arg (e.g. `ARG BASE` + `FROM $BASE`) is parameterized at build time.
    if (image.includes('$')) return 0;

    // Digest-pinned images are always reproducible.
    if (image.includes('@sha256:')) return 0;

    let issues = 0;
    const tagPart = image.includes(':') ? image.slice(image.lastIndexOf(':') + 1) : '';
    const hasTag = image.includes(':') && !image.slice(image.lastIndexOf(':') + 1).includes('/');
    if (!hasTag || tagPart.toLowerCase() === 'latest') {
      result.addCheck(`dockerfile:latest-tag:${rel}:${stage.fromLine}`, false, {
        severity: 'warning',
        file: rel,
        line: stage.fromLine,
        message: `FROM ${image} uses :latest or no tag — non-reproducible builds`,
        suggestion: 'Pin to a specific tag or, better, a digest: FROM image@sha256:...',
      });
      issues += 1;
    }
    return issues;
  }

  _checkRun(line, rel, startLine, aptUpdates, result, vars = {}, flags = [], stageOpts = {}) {
    let issues = 0;

    // curl | sh / wget | sh / download-pipe-shell
    if (/\b(curl|wget)\b[^|]*\|\s*(ba)?sh\b/i.test(line)) {
      // The fetched URL is pinned to a release (src/core/dockerfile-release-pin.js): the script cannot move
      // under a branch, but its bytes are unverified, so it is reported and does not block (ktor
      // .devcontainer/Dockerfile:65, nvm). A branch, `latest`, an unversioned or unresolved URL blocks.
      const pinned = isReleasePinned(line, vars);
      result.addCheck(`dockerfile:curl-pipe-sh:${rel}:${startLine}`, false, {
        severity: pinned ? 'warning' : 'error',
        file: rel,
        line: startLine,
        message: pinned
          ? `RUN pipes a version-pinned curl/wget download into sh — the release cannot move, but its bytes are not verified`
          : `RUN pipes curl/wget directly into sh — arbitrary remote code execution at build time`,
        suggestion: 'Download to a file, verify a checksum or signature, then execute.',
      });
      issues += 1;
    }

    // sudo inside a RUN is almost always wrong
    if (/\bsudo\b/.test(line)) {
      result.addCheck(`dockerfile:sudo:${rel}:${startLine}`, false, {
        severity: 'warning',
        file: rel,
        line: startLine,
        message: 'sudo inside Dockerfile RUN — build user is already root; sudo shouldn\'t be needed',
        suggestion: 'Remove sudo. If you need a non-root user, add USER directive instead.',
      });
      issues += 1;
    }

    // apt-get install without --no-install-recommends (unless disabled via apt.conf or -o option)
    const aptRecommendsDisabled = Boolean(stageOpts.aptNoRecommends)
      || /--no-install-recommends/.test(line)
      || APT_NO_RECOMMENDS_CONF_RE.test(line);
    if (/\bapt-get\s+install\b/.test(line) && !aptRecommendsDisabled) {
      result.addCheck(`dockerfile:apt-recommends:${rel}:${startLine}`, false, {
        severity: 'warning',
        file: rel,
        line: startLine,
        message: 'apt-get install without --no-install-recommends — bloats image with unwanted packages',
        suggestion: 'Add --no-install-recommends and install only what you need.',
      });
      issues += 1;
    }

    const cacheMountTargets = (flags || [])
      .filter((f) => f && f.name === 'mount' && /(?:^|,)type=cache(?:,|$)/i.test(f.value || ''))
      .map((f) => {
        const m = /(?:^|,)(?:target|dst|destination)=([^,\s]+)/i.exec(f.value || '');
        return m ? m[1] : '';
      });
    const hasAptListsCacheMount = cacheMountTargets.some((t) => /\/var\/lib\/apt\/lists/i.test(t));
    const hasPipCacheMount = cacheMountTargets.some((t) => /pip/i.test(t));

    // apt-get install without cleanup => layer bloat (BuildKit cache mounts are never committed to the layer)
    const cleansAptLists = /\brm\s+(?:-[rf]{2}|-[rf]\s+-[rf])\s+["']?\/var\/lib\/apt\/lists\b/.test(line);
    if (/\bapt-get\s+install\b/.test(line) && !cleansAptLists && !hasAptListsCacheMount) {
      result.addCheck(`dockerfile:apt-no-cleanup:${rel}:${startLine}`, false, {
        severity: 'info',
        file: rel,
        line: startLine,
        message: 'apt-get install without `rm -rf /var/lib/apt/lists/*` — persistent cache bloats image',
        suggestion: 'Append `&& rm -rf /var/lib/apt/lists/*` to the RUN.',
      });
      issues += 1;
    }

    // apt-get update tracking (look at raw line index for the first token)
    if (/\bapt-get\s+update\b/.test(line)) {
      aptUpdates.push(startLine);
    }

    // pip install without --no-cache-dir (unless BuildKit pip cache mount or ENV PIP_NO_CACHE_DIR is active)
    const envPipNoCache = /^(?:1|true|yes|on)$/i.test(String(vars.PIP_NO_CACHE_DIR || '').trim());
    if (/\bpip(3)?\s+install\b/.test(line) && !/--no-cache-dir/.test(line) && !hasPipCacheMount && !envPipNoCache) {
      result.addCheck(`dockerfile:pip-cache:${rel}:${startLine}`, false, {
        severity: 'info',
        file: rel,
        line: startLine,
        message: 'pip install without --no-cache-dir — caches in image layer and bloats size',
        suggestion: 'Add --no-cache-dir to every pip install inside Dockerfiles.',
      });
      issues += 1;
    }

    // npm install without production flag + cache clean
    if (/\bnpm\s+install\b/.test(line) && !/--production|--omit=dev|--only=prod/.test(line) && !/\bnpm\s+ci\b/.test(line)) {
      result.addCheck(`dockerfile:npm-dev-in-image:${rel}:${startLine}`, false, {
        severity: 'info',
        file: rel,
        line: startLine,
        message: 'npm install includes devDependencies in the final image',
        suggestion: 'Use `npm ci --omit=dev` (or a multi-stage build) for production images.',
      });
      issues += 1;
    }

    // chmod 777 or chmod -R 777 — insecure permissions
    if (/\bchmod\s+(-R\s+)?(0?777|a\+rwx)\b/.test(line)) {
      result.addCheck(`dockerfile:chmod-777:${rel}:${startLine}`, false, {
        severity: 'warning',
        file: rel,
        line: startLine,
        message: 'chmod 777 / a+rwx grants world-writable permissions — almost always wrong',
        suggestion: 'Use the minimum permissions actually required; typically 0755 or 0644.',
      });
      issues += 1;
    }

    // Detect secrets accidentally written into image via RUN
    for (const s of detectRunSecrets(line)) {
      result.addCheck(`dockerfile:secret-in-run:${s.name}:${rel}:${startLine}`, false, {
        severity: 'error',
        file: rel,
        line: startLine,
        message: `${s.message} — this secret is baked into the layer forever`,
        suggestion: 'Use BuildKit secret mounts (RUN --mount=type=secret) or a runtime env var.',
      });
      issues += 1;
    }

    return issues;
  }

  _checkAdd(inst, rel, startLine, result) {
    // ADD [--chown=...] [--chmod=...] https://... dest — silent HTTP fetch at build time
    const sources = inst.args.length > 1 ? inst.args.slice(0, -1) : inst.args;
    if (sources.some((src) => /^https?:\/\//i.test(src))) {
      result.addCheck(`dockerfile:add-url:${rel}:${startLine}`, false, {
        severity: 'warning',
        file: rel,
        line: startLine,
        message: 'ADD with a URL — no checksum verification, silent over-the-network install',
        suggestion: 'Use RUN with curl/wget + explicit checksum verification, or COPY from a prepared artifact.',
      });
      return 1;
    }
    return 0;
  }

  _checkEnvArgSecrets(inst, rel, startLine, result) {
    let issues = 0;
    for (const s of detectEnvArgSecrets(inst)) {
      result.addCheck(`dockerfile:secret-in-env:${s.name}:${rel}:${startLine}`, false, {
        severity: 'error',
        file: rel,
        line: startLine,
        message: `${s.message} — ENV/ARG bakes the value into every image built from this Dockerfile`,
        suggestion: 'Never hardcode secrets. Use BuildKit `--mount=type=secret` at build time, or runtime env vars.',
      });
      issues += 1;
    }
    return issues;
  }
}

module.exports = DockerfileModule;

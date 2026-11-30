'use strict';
/**
 * Provider and token formats: a value that names its issuer by its own shape.
 * `CREDENTIAL_PATTERNS` is what the secret-rotation module ages; the runner's
 * live-format judge (live-format-line.js) reads it and `EXTRA_PROVIDER_FORMATS`,
 * which no rule detects by shape: they only decide whether a credential a rule
 * already reported has a format.
 */

// Intentionally tight: secret-rotation is about rotation signal, not catching every possible leak.
const CREDENTIAL_PATTERNS = [
  { kind: 'aws-access-key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { kind: 'aws-secret',     re: /\baws[_-]?secret[_-]?access[_-]?key\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}["']?/gi },
  { kind: 'github-pat',     re: /\bghp_[A-Za-z0-9]{36,}\b/g },
  { kind: 'github-oauth',   re: /\bgho_[A-Za-z0-9]{36,}\b/g },
  { kind: 'github-server',  re: /\bghs_[A-Za-z0-9]{36,}\b/g },
  { kind: 'github-fine',    re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { kind: 'stripe-live',    re: /\bsk_live_[A-Za-z0-9]{24,}\b/g },
  { kind: 'stripe-restricted', re: /\brk_live_[A-Za-z0-9]{24,}\b/g },
  { kind: 'slack-token',    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'google-api',     re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'anthropic-key',  re: /\bsk-ant-api\d{2}-[A-Za-z0-9_-]{32,}\b/g },
  { kind: 'openai-project-key', re: /\bsk-proj-[A-Za-z0-9_-]{48,}\b/g },
  { kind: 'npm-token',      re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'pypi-token',     re: /\bpypi-[A-Za-z0-9_-]{50,}\b/g },
  { kind: 'huggingface-token', re: /\bhf_[A-Za-z0-9]{34,}\b/g },
  { kind: 'groq-key',       re: /\bgsk_[A-Za-z0-9]{48,}\b/g },
  { kind: 'xai-key',        re: /\bxai-[A-Za-z0-9]{48,}\b/g },
  { kind: 'replicate-token', re: /\br8_[A-Za-z0-9]{37,}\b/g },
  { kind: 'stripe-webhook', re: /\bwhsec_[A-Za-z0-9]{32,}\b/g },
  { kind: 'private-key',    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g },
  { kind: 'jwt',            re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

const EXTRA_PROVIDER_FORMATS = [
  { kind: 'gitlab-token', re: /\bgl(?:pat|dt|rt|cbt|ptt|soat)-[A-Za-z0-9_-]{20,}/g },
  { kind: 'slack-webhook', re: /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{20,}/g },
];

/** Kinds whose match is keyed on a name, not on the value's own shape. */
const NAME_KEYED_KINDS = new Set(['aws-secret']);

module.exports = { CREDENTIAL_PATTERNS, EXTRA_PROVIDER_FORMATS, NAME_KEYED_KINDS };

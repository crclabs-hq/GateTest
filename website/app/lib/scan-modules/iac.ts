/**
 * Infrastructure-as-code scan modules: iacSecurity (#18) and ciHardening (#19).
 */
import { lineOf, scanLineRules, type ModuleContext, type ModuleOutput, type ModuleRunner, type RepoFile } from "./types";

const isDockerfile = (p: string): boolean => {
  const base = p.split("/").pop() || "";
  return /^Dockerfile($|\.)/i.test(base) || /\.dockerfile$/i.test(base);
};
const isKubernetesYaml = (c: string, p: string): boolean =>
  /\.ya?ml$/i.test(p) && /^\s*apiVersion\s*:/m.test(c) && /^\s*kind\s*:/m.test(c);
const isTerraform = (p: string): boolean => /\.tf$/i.test(p);

const DOCKER_LINE_RULES: ReadonlyArray<{ re: RegExp; msg: (trimmed: string) => string }> = [
  { re: /^USER\s+(root|0)\s*$/i, msg: () => "USER root — drop to a non-root user for runtime" },
  { re: /^ADD\s+https?:\/\//i, msg: () => "ADD from a URL — use RUN curl -f with --checksum or prefer COPY" },
  { re: /^(ENV|ARG)\s+([A-Z_]*(KEY|SECRET|TOKEN|PASSWORD))\s*=/i, msg: (t) => `${t.split(/\s/)[0]} sets a secret-looking var — use BuildKit --secret instead` },
  { re: /(?:curl|wget)[^|]*\|\s*(sh|bash)/i, msg: () => "pipes remote script into shell — pin a checksum or vendor the script" },
];

function scanDockerfile(f: RepoFile, details: string[]): { checks: number; issues: number } {
  let checks = 0;
  let issues = 0;
  const lines = f.content.split("\n");

  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const ln = i + 1;
    const fromMatch = trimmed.match(/^FROM\s+([^\s]+)/i);
    if (fromMatch) {
      checks++;
      const image = fromMatch[1];
      if (image !== "scratch") {
        if (image.endsWith(":latest")) { issues++; details.push(`${f.path}:${ln}: FROM uses :latest — pin to a specific digest or tag`); }
        else if (!image.includes(":") && !image.includes("@")) { issues++; details.push(`${f.path}:${ln}: FROM has no tag — defaults to :latest, pin an explicit version`); }
      }
    }
    for (const rule of DOCKER_LINE_RULES) {
      if (rule.re.test(trimmed)) { checks++; issues++; details.push(`${f.path}:${ln}: ${rule.msg(trimmed)}`); }
    }
  });

  checks++;
  if (!lines.some((l) => /^\s*USER\s+(?!root\b)(?!0\b)\S+/i.test(l))) {
    issues++;
    details.push(`${f.path}: no non-root USER directive — container runs as root by default`);
  }
  return { checks, issues };
}

const K8S_RULES = [
  { re: /^\s*privileged\s*:\s*true\b/m, msg: "privileged: true — container has full host access" },
  { re: /^\s*hostNetwork\s*:\s*true\b/m, msg: "hostNetwork: true — pod shares host network stack" },
  { re: /^\s*hostPID\s*:\s*true\b/m, msg: "hostPID: true — pod shares host PID namespace" },
  { re: /^\s*runAsUser\s*:\s*0\b/m, msg: "runAsUser: 0 — pod runs as root" },
  { re: /^\s*allowPrivilegeEscalation\s*:\s*true\b/m, msg: "allowPrivilegeEscalation: true — disable unless absolutely required" },
  { re: /capabilities\s*:\s*\n\s*add\s*:\s*\n\s*-\s*ALL/m, msg: "capabilities.add: [ALL] — grants all Linux capabilities" },
  { re: /^\s*image\s*:\s*[^\s]+:latest\s*$/m, msg: "image uses :latest tag — pin a specific digest or tag" },
  { re: /^\s*image\s*:\s*([^\s:]+)\s*$/m, msg: "image has no tag — defaults to :latest" },
];

const TF_RULES = [
  { re: /cidr_blocks\s*=\s*\[\s*"0\.0\.0\.0\/0"\s*\]/, msg: "cidr_blocks open to the internet (0.0.0.0/0)" },
  { re: /acl\s*=\s*"public-read(?:-write)?"/, msg: "S3 ACL public-read — bucket is world-readable" },
  { re: /(access_key|secret_key|password)\s*=\s*"[A-Za-z0-9_\-]{12,}"/i, msg: "hardcoded credential in Terraform — move to a secrets manager" },
  { re: /resource\s+"aws_ebs_volume"[\s\S]*?encrypted\s*=\s*false/, msg: "EBS volume encrypted = false" },
];

export const iacSecurity: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const details: string[] = [];
  let checks = 0, issues = 0, inspected = 0;

  for (const f of ctx.fileContents) {
    const r = isDockerfile(f.path) ? scanDockerfile(f, details)
      : isKubernetesYaml(f.content, f.path) ? scanLineRules(f, K8S_RULES, details)
      : isTerraform(f.path) ? scanLineRules(f, TF_RULES, details)
      : null;
    if (r) { inspected++; checks += r.checks; issues += r.issues; }
  }

  return inspected === 0
    ? { checks: 0, issues: 0, details: [], skipped: "no Dockerfile, Kubernetes manifest, or Terraform file found" }
    : { checks, issues, details };
};

export const ciHardening: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const workflows = ctx.fileContents.filter((f) => /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(f.path));
  if (workflows.length === 0) return { checks: 0, issues: 0, details: [], skipped: "no .github/workflows/*.yml files found" };

  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const f of workflows) {
    const c = f.content;

    checks++;
    if (/^\s*-?\s*pull_request_target\b/m.test(c) || /on\s*:\s*\{[^}]*pull_request_target/m.test(c)) {
      issues++;
      details.push(
        /actions\/checkout[\s\S]{0,400}ref:\s*\$\{\{\s*github\.event\.pull_request\.head/.test(c)
          ? `${f.path}: pull_request_target + checkout of PR head ref — classic pwn-request pattern`
          : `${f.path}: uses pull_request_target — high-risk trigger, review permissions carefully`
      );
    }

    for (const m of c.matchAll(/uses:\s*([^\s#]+)@([^\s#]+)/g)) {
      checks++;
      const ref = m[2];
      if (/^[0-9a-f]{40}$/i.test(ref)) continue;
      if (ref === "main" || ref === "master" || ref === "HEAD") {
        issues++;
        details.push(`${f.path}:${lineOf(c, m.index!)}: uses ${m[1]}@${ref} — pin to a commit SHA`);
      } else if (/^v?\d/.test(ref)) {
        issues++;
        details.push(`${f.path}:${lineOf(c, m.index!)}: uses ${m[1]}@${ref} — tags are mutable, pin to a commit SHA`);
      }
    }

    checks++;
    if (!/^\s*permissions\s*:/m.test(c)) {
      issues++;
      details.push(`${f.path}: no top-level permissions: — token defaults to broad scope, add \`permissions: read-all\``);
    }

    checks++;
    if (/run:[\s\S]*?secrets\./m.test(c) && /run:[\s\S]*?github\.event\.[a-z_]+\./m.test(c)) {
      issues++;
      details.push(`${f.path}: a run: step references both secrets.* and github.event.* — untrusted input can exfiltrate the secret`);
    }

    const pipe = /(?:curl|wget)[^|\n]*\|\s*(sh|bash)/.exec(c);
    checks++;
    if (pipe) {
      issues++;
      details.push(`${f.path}:${lineOf(c, pipe.index)}: pipes remote script into shell — pin a checksum or vendor the installer`);
    }
  }

  return { checks, issues, details };
};

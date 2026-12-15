import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, T, AI, AI_SECOND, mailto } from "../terms/terms-facts";

/**
 * Data for /legal/ai-transparency.
 *
 * This is a legal disclosure, so it names the AI providers (from the
 * sub-processor list in _facts.js); customer copy elsewhere stays
 * vendor-neutral. What is sent, the retention and the opt-outs restate the
 * Privacy Policy's "AI Processing" section, never a second set of facts.
 */
/**
 * Where the two safeguards in lib/prompt-injection-guard.js really run
 * (traced 2026-11-22): `wrapUntrusted` in pair-review, architecture-annotator,
 * nuclear-diagnoser, cross-finding-correlator, executive-summary and
 * lib/surgical-fix; `scanOutputForLeaks` in the first five. The whole-file fix
 * prompt, consensus, test generation and scan-modules/ai.ts use neither, and
 * the text says so. tests/legal-policy-set.test.js compares this with the
 * imports, so the claim cannot outgrow the code again.
 */
export const PROMPT_GUARD = "**Guarding the prompt.** In fix review, architecture notes, Forensic diagnosis, finding correlation, the summary reports and line-level fixes, your code is handed to the model inside marked delimiters with an instruction to treat it as data and to follow no instruction written in it. Whole-file fix generation, the optional second-opinion review, generated tests and AI review during a scan do not add that wrapper yet.";
export const OUTPUT_CHECK = "**Checking the output.** In fix review, architecture notes, Forensic diagnosis, finding correlation and the summary reports, model output is checked for credential patterns and for our own instructions, and output that fails is withheld. A generated fix is not put through that check: it reaches you as a branch or pull request to review.";

export const DOC: LegalDoc = {
  title: "AI Transparency",
  intro: "Where GateTest uses AI and where it does not, what an AI feature sends to the provider and how long it is kept there, why its output has to be checked by a person, and how to use GateTest without sending your code to an AI provider at all.",
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "where-ai-is-not-used",
      heading: "Where AI Is Not Used",
      body: [
        { p: "**The scan verdict is not produced by AI.** The modules that decide whether a scan passes or fails are rule-based: the same code gives the same findings every time, and nothing is sent to a model provider to produce them. A scan that does not include an AI feature sends none of your code to an AI provider." },
      ],
    },
    {
      id: "where-ai-is-used",
      heading: "Where AI Is Used",
      body: [
        { table: {
          headers: ["Feature", "What the AI does", "Where"],
          rows: [
            ["**AI review**", "Reads files with findings and comments on them", `Hosted plans that include it; the monthly allowance on ${T.continuous.name}`],
            ["**Fix generation**", "Writes a proposed change for a finding, delivered as a branch or pull request", `${T.fix.name} and ${T.forensic.name}; \`gatetest fix\` in the CLI; the \`fix_issue\` MCP tool`],
            ["**Fix review**", "A second pass that criticises each proposed fix before you see it", `${T.fix.name} and ${T.forensic.name}`],
            ["**Diagnosis and reports**", "Explains each finding, relates findings to each other, and writes the summary reports", `${T.forensic.name}; the \`explain_finding\` MCP tool`],
            ["**Support assistant**", "Answers questions on the site from our published prices and policies", "The support page, which says before you type whether a model is in use and whether anything is kept"],
          ],
        } },
      ],
    },
    {
      id: "output-can-be-wrong",
      heading: "AI Output Can Be Wrong",
      body: [
        { p: "A language model is probabilistic. Its review, its explanation, and its fix may be inaccurate, incomplete, out of date, or insecure. It may flag something that is not a problem, miss something that is, refer to a function or a library that does not exist, or introduce a new bug while fixing an old one." },
        { p: "**A person must review and test every AI-generated change before it is merged.** GateTest delivers a fix as a branch or a pull request and never merges to your default branch. Whether to merge is your decision, and the code you ship is your responsibility. The [Terms of Service](/legal/terms#ai-features) say the same." },
        { p: "AI output is information, not professional advice, and must not be the sole basis for a security certification, a compliance sign-off, or a statement to a third party." },
      ],
    },
    {
      id: "what-is-sent",
      heading: "What Is Sent to the AI Provider",
      body: [
        { list: [
          `**The provider.** ${AI.entity} (${AI.name}), through its API, under its [commercial terms](${AI.terms}).`,
          "**What goes.** The complete contents of each file being reviewed or fixed, its path, the text of the finding, and our instructions to the model. We send whole files because a fix that cannot see the surrounding code is usually a wrong one.",
          "**What does not go.** The rest of the repository; files with no finding under review; your account details; your payment details.",
          PROMPT_GUARD,
          OUTPUT_CHECK,
        ] },
        { p: `**Optional second provider.** On a ${T.forensic.name} you may turn on a second-opinion review. The files being fixed are then also sent to ${AI_SECOND.entity} (${AI_SECOND.name}). Nothing is sent there unless you turn it on.` },
      ],
    },
    {
      id: "retention-and-training",
      heading: "Retention and Training",
      body: [
        { list: [
          `**Retention at the provider.** ${AI.name} keeps API inputs and outputs for its standard ${F.AI_PROVIDER_RETENTION_DAYS} days. This is not a zero-data-retention arrangement. We say so plainly so that you can decide which repositories to use AI features on.`,
          `**No training on your code.** Under ${AI.name}'s commercial terms, what we send is not used to train its models.`,
          "**We do not train models.** GateTest does not train or fine-tune a language model on customers' code, findings, or conversations.",
          "**Retention with us.** We do not keep your source code after a scan. Findings and reports, including AI-written ones, are kept as the [Privacy Policy](/legal/privacy#data-retention) sets out.",
        ] },
      ],
    },
    {
      id: "your-choices",
      heading: "Keeping Your Code Away From AI",
      body: [
        { list: [
          "**Use the deterministic scan only.** A scan with no AI feature sends nothing to an AI provider.",
          "**Run it locally.** The CLI and the local MCP server run on your machine. Their AI features run only when you invoke them, and only with your own provider key, under your own agreement with that provider. Without a key they do not run.",
          "**Bring your own key to the hosted service.** The hosted fix route accepts your own provider key with a request. It is used for that request only and is never stored, logged, or shown back. Your code still goes to the provider, but under your account and your terms with it.",
          "**Choose the repository.** AI features run on the repository you point them at and on no other.",
          "**Leave the second provider off.** It is off unless you turn it on.",
        ] },
      ],
    },
    {
      id: "automated-decisions",
      heading: "Automated Decisions About People",
      body: [
        { p: "GateTest's findings, scores, and AI output describe code, not people. We do not use AI to make a decision about you that has a legal or similarly significant effect. Whether a failed scan blocks a merge is a setting you control in your own pipeline. If you want a person to look at a result, e-mail us and one will." },
      ],
    },
    {
      id: "report-a-problem",
      heading: "Reporting a Problem With AI Output",
      body: [
        { p: `If an AI feature produced something wrong, unsafe, or offensive, e-mail ${mailto("AI output")} with the scan ID and what it produced. A wrong finding or a bad fix is a defect we investigate.` },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `**${F.LEGAL_ENTITY}**, ${mailto("AI output")}. The providers named here are also on the [sub-processor list](/legal/sub-processors).` },
      ],
    },
  ],
};

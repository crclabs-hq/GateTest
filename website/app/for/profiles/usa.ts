import type { CountryProfile } from "./types";

export const usa: CountryProfile = {
  slug: "usa",
  dateLocale: "en-US",
  eyebrow: "For teams in the United States",
  headline: "Catch it before the merge, not in the audit.",
  lede:
    "From health-tech in Boston to payments in San Francisco, US teams ship code that touches patient records, card numbers and customer data. GateTest scans every pull request for the leaked key, the risky package and the unfinished code, and tells you plainly what it could not check.",
  stackModules: ["python", "java", "terraform", "kubernetes"],
  stackNote:
    "A good first scan for a US health, payments or SaaS repository: the application languages and the infrastructure files that ship beside them.",
  zoneNote:
    "The CLI and the GitHub Action run when your pipeline runs, so a push from Pacific time is checked at the moment of the push, not in someone else's morning.",
  teamLine: "Your repository, your pull requests, your pace. Here is how a US team gets involved.",
  enterpriseLine:
    "Rolling GateTest out across an organization? Enterprise is contact-based: org-wide scanning, signed reports and the compliance evidence pack, scoped with you.",
  regulationPages: [
    { slug: "hipaa", label: "HIPAA" },
    { slug: "ccpa", label: "CCPA" },
    { slug: "pci-dss", label: "PCI DSS" },
  ],
};

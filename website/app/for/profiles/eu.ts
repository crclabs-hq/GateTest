import type { CountryProfile } from "./types";

export const eu: CountryProfile = {
  slug: "eu",
  dateLocale: "en-IE",
  eyebrow: "For teams across the European Union",
  headline: "One gate for code that serves customers in every member state.",
  lede:
    "From Berlin and Amsterdam to Paris, Dublin and Stockholm, European teams ship one codebase to customers in many countries. GateTest scans each pull request for the committed secret, the personal data in a log and the unmaintained dependency, and names what it could not check.",
  stackModules: ["java", "python", "kubernetes", "dockerfile"],
  stackNote:
    "A practical first scan for a cross-border product team: the application languages and the container and cluster files that deploy them.",
  zoneNote:
    "Teams here often span several time zones inside one product. The scan runs in your pipeline on every push and leaves its result on the pull request, so the colleague who opens it next sees it, wherever they are.",
  teamLine: "Your repository, your pull requests, your pace. Here is how a European team gets involved.",
  enterpriseLine:
    "Rolling GateTest out across an organisation with teams in several countries? Enterprise is contact-based: organisation-wide scanning, signed reports and the compliance evidence pack, scoped with you.",
  regulationPages: [{ slug: "gdpr", label: "GDPR" }],
};

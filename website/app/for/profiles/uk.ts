import type { CountryProfile } from "./types";

export const uk: CountryProfile = {
  slug: "uk",
  dateLocale: "en-GB",
  eyebrow: "For teams in the United Kingdom",
  headline: "Every pull request checked before it reaches your customers.",
  lede:
    "From fintech in London to health and public-service teams in Manchester, Edinburgh and Cardiff, UK teams ship software that handles personal data. GateTest checks each change for committed secrets, risky dependencies and accessibility faults, and lists anything it could not check.",
  stackModules: ["csharp", "java", "python", "terraform"],
  stackNote:
    "A sensible first scan for a UK service team: the application languages most services are written in, and the infrastructure code beside them.",
  zoneNote:
    "The CLI and the GitHub Action run when your pipeline runs, so a late push from your office in Leeds or Glasgow is checked as it lands, with the result waiting on the pull request.",
  teamLine: "Your repository, your pull requests, your pace. Here is how a UK team gets involved.",
  enterpriseLine:
    "Rolling GateTest out across an organisation? Enterprise is contact-based: organisation-wide scanning, signed reports and the compliance evidence pack, scoped with you.",
  regulationPages: [{ slug: "gdpr", label: "GDPR (UK GDPR mirrors it)" }],
};

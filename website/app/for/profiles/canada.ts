import type { CountryProfile } from "./types";

export const canada: CountryProfile = {
  slug: "canada",
  dateLocale: "en-CA",
  eyebrow: "For teams in Canada",
  headline: "One scan on every pull request, from Vancouver to Halifax.",
  lede:
    "From SaaS in Toronto and Ottawa to health-tech in Vancouver and product teams in Montreal and Calgary, Canadian teams ship software that holds personal information. GateTest checks each change for the committed secret, the personal data in a log and the risky dependency, and says what it could not check.",
  stackModules: ["python", "go", "java", "swift"],
  stackNote:
    "A practical first scan for a Canadian product team: the backend languages, plus the mobile language for apps that ship to phones.",
  zoneNote:
    "Canada spans six time zones, and a team can span several. The scan runs in your pipeline on every push and leaves its result on the pull request for whoever opens it next.",
  teamLine: "Your repository, your pull requests, your pace. Here is how a Canadian team gets involved.",
  enterpriseLine:
    "Rolling GateTest out across an organization? Enterprise is contact-based: organization-wide scanning, signed reports and the compliance evidence pack, scoped with you.",
  regulationPages: [],
};

import type { CountryProfile } from "./types";

export const singapore: CountryProfile = {
  slug: "singapore",
  dateLocale: "en-SG",
  eyebrow: "For teams in Singapore",
  headline: "A gate that keeps up with a team that ships daily.",
  lede:
    "Fintech, logistics and government-technology teams in Singapore ship fast and sell to buyers who ask hard questions. GateTest scans every pull request for the committed secret, the weak TLS configuration and the risky dependency, and names what it could not check.",
  stackModules: ["java", "kotlin", "go", "kubernetes"],
  stackNote:
    "A sensible first scan for a Singapore platform team: the backend and mobile languages, and the cluster files that deploy them.",
  zoneNote:
    "Your day overlaps Asia, Europe and the Americas in turn. The scan runs in your pipeline on every push and leaves its result on the pull request, so each region's reviewer finds it ready.",
  teamLine: "Your repository, your pull requests, your pace. Here is how a Singapore team gets involved.",
  enterpriseLine:
    "Rolling GateTest out across an organisation, or answering a buyer's security questionnaire? Enterprise is contact-based: organisation-wide scanning, signed reports and the compliance evidence pack, scoped with you.",
  regulationPages: [],
};

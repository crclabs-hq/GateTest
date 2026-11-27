import type { CountryProfile } from "./types";

export const newZealand: CountryProfile = {
  slug: "new-zealand",
  dateLocale: "en-NZ",
  eyebrow: "For teams in New Zealand",
  headline: "A small team can still hold a whole gate.",
  lede:
    "In Wellington, Auckland, Christchurch and Dunedin, teams ship software for customers at home and abroad, often without a dedicated security department. GateTest scans every pull request for the committed secret, the personal data in a log and the risky dependency, and tells you what it could not check.",
  stackModules: ["php", "python", "csharp", "terraform"],
  stackNote:
    "A practical first scan for a New Zealand product team: the web and application languages, and the infrastructure files that ship with them.",
  zoneNote:
    "You start the day before most of the world does. The scan runs when you push, in your own pipeline, and the result waits on the pull request when you are back.",
  teamLine: "Your repository, your pull requests, your pace. Here is how a New Zealand team gets involved.",
  enterpriseLine:
    "Rolling GateTest out across an organisation? Enterprise is contact-based: organisation-wide scanning, signed reports and the compliance evidence pack, scoped with you.",
  regulationPages: [],
};

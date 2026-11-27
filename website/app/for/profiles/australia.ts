import type { CountryProfile } from "./types";

export const australia: CountryProfile = {
  slug: "australia",
  dateLocale: "en-AU",
  eyebrow: "For teams in Australia",
  headline: "Your next pull request, checked while you start the one after.",
  lede:
    "From fintech in Sydney and Melbourne to health, resources and government teams in Brisbane, Perth and Canberra, Australian teams ship software that carries other people's data. GateTest scans each change for the committed credential, the risky dependency and the weak TLS setting, and says what it could not check.",
  stackModules: ["csharp", "kotlin", "python", "terraform"],
  stackNote:
    "A reasonable first scan for an Australian service or mobile team: the application languages and the infrastructure files beside them.",
  zoneNote:
    "Your working day ends while much of the world's begins. The scan runs in your own pipeline when you push, so the result is on the pull request before you log off.",
  teamLine: "Your repository, your pull requests, your pace. Here is how an Australian team gets involved.",
  enterpriseLine:
    "Rolling GateTest out across an organisation? Enterprise is contact-based: organisation-wide scanning, signed reports and the compliance evidence pack, scoped with you.",
  regulationPages: [],
};

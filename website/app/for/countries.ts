/**
 * Country-specific landing pages for /for/<country> URLs.
 *
 * Each entry powers a programmatically-generated SEO page that speaks to devs
 * in that country in their own regulatory vocabulary.
 *
 * Honesty principle (Bible Forbidden #1, Boss Rule #8, Craig 2026-11-16):
 *   - Every law, regulation or standard named here was checked against its
 *     primary source on COUNTRY_FACTS_REVIEWED. The source URL sits in
 *     `source` on each clause and in `sources` on each country, and the page
 *     prints both. A claim that could not be checked was removed.
 *   - We say what a module flags in code, never that a team is "compliant":
 *     the audit itself needs a human assessor.
 *   - No hosting, cloud or infrastructure names appear here: GateTest does
 *     not check where data is stored, and naming hosts helps attackers.
 *   - No invented statistics: nothing is counted except from this file.
 */
import { TOTAL_MODULES } from "@/app/lib/module-count";

/** The day every regulation claim below was last checked against its source. */
export const COUNTRY_FACTS_REVIEWED = "2026-11-24";

export interface CountrySource {
  label: string;
  /** Primary source: the regulator, the legislation, or the standard's owner. */
  url: string;
}

export interface Country {
  /** URL-safe lowercase slug used at /for/<slug>. */
  slug: string;
  /** Display name as devs in that country know it. */
  name: string;
  /** Short alpha-2 code, renderable as plain text. */
  flag: string;
  /** The regimes devs in this country answer to. */
  primaryRegulation: string;
  /** Authoritative external link for the primary regulation. */
  regulationLink: string;
  /** Optional internal slug if a /regulation/<slug> page exists. */
  regulationInternalSlug?: string;
  /** Optional factual one-line market-size note. Omit if we can't source it. */
  marketSize?: string;
  /** Unique <title> for the page (60 characters or fewer). */
  metaTitle: string;
  /** Unique meta description (160 characters or fewer). */
  metaDescription: string;
  /** 1-2 sentence pitch tailored to the country. */
  whyGateTestFits: string;
  /** 3 GateTest module names most relevant to devs there (camelCase, match modules-data.ts). */
  topThreeModules: string[];
  /** Module-to-clause mappings, each tied to a real GateTest module and a primary source. */
  complianceBullets: { clause: string; module: string; explanation: string; source: string }[];
  /** 3 use-case bullets. */
  useCases: string[];
  /** Country-specific honest caveats. */
  countryCaveats: string[];
  /** Primary sources for everything above, printed on the page. */
  sources: CountrySource[];
  /** Open Graph locale (e.g. "en_US", "en_GB"). */
  ogLocale: string;
}

export const COUNTRIES: Country[] = [
  {
    slug: "usa",
    name: "United States",
    flag: "US",
    primaryRegulation: "HIPAA, CCPA, SOX and PCI DSS",
    // Primary source: HHS, the HIPAA Security Rule.
    regulationLink: "https://www.hhs.gov/hipaa/for-professionals/security/index.html",
    metaTitle: "GateTest for the US: HIPAA, PCI DSS, CCPA and SOX",
    metaDescription:
      "Code-level security findings for US teams working under HIPAA, PCI DSS, CCPA and SOX. Secrets, logs, dependencies and more, scanned before code ships.",
    whyGateTestFits:
      `US teams often answer to several regimes at once: HIPAA for health data, CCPA for California consumer data, SOX for financial reporting controls and PCI DSS for cards. GateTest's ${TOTAL_MODULES} modules report the code-level findings each of those reviews tends to touch, in one scan, before code ships.`,
    topThreeModules: ["secrets", "logPii", "dependencies"],
    complianceBullets: [
      {
        // 45 CFR 164.308(a)(5)(ii)(D): password management, an addressable specification.
        clause: "HIPAA Security Rule, 45 CFR 164.308(a)(5)(ii)(D): password management",
        module: "secretRotation",
        explanation:
          "The Security Rule lists procedures for creating, changing and safeguarding passwords. Secret Rotation dates committed credentials from git history and flags those older than 90 days (error) or 30 days (warning). It covers credentials in the repository, not your identity provider's password policy.",
        source: "https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/subpart-C",
      },
      {
        // Cal. Civ. Code 1798.150: private right of action after a breach caused by a failure to maintain reasonable security.
        clause: "CCPA, Cal. Civ. Code 1798.150: breaches and reasonable security",
        module: "secrets",
        explanation:
          "California gives consumers a private right of action when a breach follows a failure to maintain reasonable security. A credential committed to a repository is an avoidable exposure; secrets flags hardcoded API keys, cloud access keys, tokens, private keys and password-bearing database URLs before they merge.",
        source: "https://leginfo.legislature.ca.gov/faces/codes_displaySection.xhtml?lawCode=CIV&sectionNum=1798.150",
      },
      {
        // PCI DSS v4.0 requirement 6.2.4: techniques to prevent or mitigate common software attacks.
        clause: "PCI DSS v4.0, requirement 6.2.4: preventing common software attacks",
        module: "ssrf",
        explanation:
          "Requirement 6.2.4 asks for engineering techniques that prevent or mitigate common attacks in bespoke software. ssrf follows request-controlled values (req.body, req.query, req.params) to outbound fetch, axios and http.request calls and flags the ones with no allowlist.",
        source: "https://www.pcisecuritystandards.org/document_library/",
      },
      {
        // PCI DSS v4.0 requirement 6.3.2: inventory of bespoke and third-party software components.
        clause: "PCI DSS v4.0, requirement 6.3.2: software component inventory",
        module: "dependencies",
        explanation:
          "Requirement 6.3.2 asks you to keep an inventory of the third-party components in your software. dependencies checks the files that inventory is built from across npm, pip, Poetry, go.mod, Cargo, Bundler, Composer, Maven and Gradle, and flags wildcard versions, latest pins, deprecated packages and missing lockfiles.",
        source: "https://www.pcisecuritystandards.org/document_library/",
      },
      {
        // SOX section 404 requires management to assess internal control over financial reporting; the Act names no IT control.
        clause: "SOX section 404: internal control over financial reporting",
        module: "prSize",
        explanation:
          "Section 404 does not name change management; auditors commonly test it as an IT general control. PR Size caps the files and lines in a pull request so a change stays reviewable, which is the kind of evidence that testing looks for.",
        source: "https://www.congress.gov/bill/107th-congress/house-bill/3763/text",
      },
      {
        // 45 CFR 164.312(b): audit controls.
        clause: "HIPAA Security Rule, 45 CFR 164.312(b): audit controls",
        module: "logPii",
        explanation:
          "Audit controls record activity in systems that hold electronic health information. Logs that record activity can also capture the payload. Log PII flags log calls that write passwords, tokens, request bodies or whole user objects, so the audit trail does not become another copy of the data it protects.",
        source: "https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/subpart-C",
      },
    ],
    useCases: [
      "A health-tech team preparing its HIPAA security risk analysis and wanting the code-level findings first",
      "A payments product collecting secure-development evidence for a PCI DSS assessment",
      "A SaaS company that holds California consumer data and wants avoidable exposures closed before merge",
    ],
    countryCaveats: [
      "GateTest reports technical findings. HIPAA has no certification scheme, PCI DSS validation is done by a Qualified Security Assessor or a self-assessment questionnaire depending on your level, and a SOX audit is done by your independent auditor.",
      "GateTest does not check where your data is stored or processed. Residency and contract terms are outside what a code scan can see.",
    ],
    sources: [
      { label: "HHS: HIPAA Security Rule", url: "https://www.hhs.gov/hipaa/for-professionals/security/index.html" },
      { label: "eCFR: 45 CFR Part 164, Subpart C", url: "https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/subpart-C" },
      { label: "California Civil Code section 1798.150", url: "https://leginfo.legislature.ca.gov/faces/codes_displaySection.xhtml?lawCode=CIV&sectionNum=1798.150" },
      { label: "PCI Security Standards Council: PCI DSS v4.0", url: "https://www.pcisecuritystandards.org/document_library/" },
      { label: "Sarbanes-Oxley Act of 2002 (H.R. 3763), section 404", url: "https://www.congress.gov/bill/107th-congress/house-bill/3763/text" },
    ],
    ogLocale: "en_US",
  },
  {
    slug: "uk",
    name: "United Kingdom",
    flag: "UK",
    primaryRegulation: "UK GDPR and Cyber Essentials",
    // Primary source: the ICO's UK GDPR guidance.
    regulationLink: "https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/",
    metaTitle: "GateTest for the UK: UK GDPR and Cyber Essentials scans",
    metaDescription:
      "Code-level findings for UK teams working under UK GDPR and Cyber Essentials: committed secrets, personal data in logs, web headers and dependencies.",
    whyGateTestFits:
      `UK GDPR sets the law for personal data, and the NCSC's Cyber Essentials scheme is the baseline many UK buyers ask suppliers to hold. GateTest's ${TOTAL_MODULES} modules report the code-level findings behind both: committed secrets, personal data in logs, web security headers and dependency hygiene.`,
    topThreeModules: ["logPii", "secrets", "webHeaders"],
    complianceBullets: [
      {
        // UK GDPR Article 32: security of processing; appropriate technical and organisational measures.
        clause: "UK GDPR Article 32: security of processing",
        module: "secrets",
        explanation:
          "Article 32 covers appropriate technical and organisational measures. A credential committed to a repository is an avoidable exposure; secrets flags hardcoded keys, tokens, private keys and password-bearing database URLs before they merge.",
        source: "https://www.legislation.gov.uk/eur/2016/679/contents",
      },
      {
        // UK GDPR Article 32 names encryption among the measures; HSTS and CSP are web-layer controls.
        clause: "UK GDPR Article 32: web-layer controls",
        module: "webHeaders",
        explanation:
          "Web Headers reads your config files for a CSP that allows unsafe-eval, HSTS shorter than 180 days, wildcard CORS with credentials and a missing X-Content-Type-Options header. These are findings in how the site is configured, not a statement that Article 32 prescribes a specific header.",
        source: "https://www.legislation.gov.uk/eur/2016/679/contents",
      },
      {
        // UK GDPR Article 5(1)(f): integrity and confidentiality.
        clause: "UK GDPR Article 5(1)(f): integrity and confidentiality",
        module: "logPii",
        explanation:
          "Personal data should be processed with appropriate security. Log PII flags logger calls that write request bodies, passwords, tokens, cookies or sessions, a common way personal data ends up somewhere it was never meant to be.",
        source: "https://www.legislation.gov.uk/eur/2016/679/contents",
      },
      {
        // UK GDPR Article 25: data protection by design and by default.
        clause: "UK GDPR Article 25: data protection by design and by default",
        module: "envVars",
        explanation:
          "Env Vars compares .env.example with the environment variables your code reads, and flags NEXT_PUBLIC_*, VITE_* and REACT_APP_* names that carry secrets into client-side bundles.",
        source: "https://www.legislation.gov.uk/eur/2016/679/contents",
      },
      {
        // Cyber Essentials has five technical controls, one of which is security update management.
        clause: "Cyber Essentials: security update management",
        module: "dependencies",
        explanation:
          "Cyber Essentials covers keeping in-scope software up to date across your devices and servers. GateTest sees only your application's dependencies: dependencies flags wildcard versions, latest pins, deprecated packages and missing lockfiles across npm, pip, Bundler, Composer, Maven and Gradle.",
        source: "https://www.ncsc.gov.uk/cyberessentials",
      },
    ],
    useCases: [
      "A London fintech preparing for a Cyber Essentials Plus assessment",
      "A supplier to UK public-sector buyers who ask for Cyber Essentials",
      "A UK retailer that wants personal data kept out of its logs and client bundles",
    ],
    countryCaveats: [
      "GateTest is not a Cyber Essentials certification body. The scheme is run by the NCSC and delivered through IASME and its certification bodies, and it assesses your organisation's devices, networks and accounts, which a code scan does not see.",
      "UK GDPR is being amended by the Data (Use and Access) Act 2025, which received Royal Assent on 19 June 2025 and commences in stages. Check which changes apply to you.",
    ],
    sources: [
      { label: "ICO: UK GDPR guidance and resources", url: "https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/" },
      { label: "legislation.gov.uk: UK GDPR", url: "https://www.legislation.gov.uk/eur/2016/679/contents" },
      { label: "NCSC: Cyber Essentials", url: "https://www.ncsc.gov.uk/cyberessentials" },
      { label: "GOV.UK: Data (Use and Access) Act 2025 changes", url: "https://www.gov.uk/guidance/data-use-and-access-act-2025-data-protection-and-privacy-changes" },
    ],
    ogLocale: "en_GB",
  },
  {
    slug: "eu",
    name: "European Union",
    flag: "EU",
    primaryRegulation: "GDPR, NIS2 and DORA",
    // Primary source: EUR-Lex, Regulation (EU) 2016/679.
    regulationLink: "https://eur-lex.europa.eu/eli/reg/2016/679/oj",
    metaTitle: "GateTest for the EU: GDPR, NIS2 and DORA code scanning",
    metaDescription:
      "Code-level findings for EU teams under GDPR, NIS2 and DORA: committed secrets, personal data in logs, dependency hygiene and disabled TLS verification.",
    whyGateTestFits:
      `GDPR covers personal data, NIS2 sets cybersecurity risk-management duties for essential and important entities, and DORA covers ICT risk for financial entities. GateTest's ${TOTAL_MODULES} modules report the code-level findings behind those duties without a second tool.`,
    topThreeModules: ["logPii", "envVars", "secrets"],
    complianceBullets: [
      {
        // GDPR Article 32: security of processing.
        clause: "GDPR Article 32: security of processing",
        module: "secrets",
        explanation:
          "Article 32 covers appropriate technical and organisational measures. secrets flags committed AWS-style access keys, GitHub tokens, payment keys, chat tokens, private-key blocks, JWTs and password-bearing database URLs before they merge.",
        source: "https://eur-lex.europa.eu/eli/reg/2016/679/oj",
      },
      {
        // GDPR Article 5(1)(f): integrity and confidentiality.
        clause: "GDPR Article 5(1)(f): integrity and confidentiality",
        module: "logPii",
        explanation:
          "Log PII flags logger calls that write passwords, tokens, request bodies, whole user objects or template-string interpolations of sensitive identifiers.",
        source: "https://eur-lex.europa.eu/eli/reg/2016/679/oj",
      },
      {
        // GDPR Article 25: data protection by design and by default.
        clause: "GDPR Article 25: data protection by design and by default",
        module: "envVars",
        explanation:
          "Env Vars flags NEXT_PUBLIC_*, VITE_* and REACT_APP_* names that bundle secrets into client-side code, and variables declared but never read, which often mark abandoned configuration.",
        source: "https://eur-lex.europa.eu/eli/reg/2016/679/oj",
      },
      {
        // NIS2 Article 21(2)(d) supply chain security and (e) security in acquisition, development and maintenance.
        clause: "NIS2 Article 21(2)(d) and (e): supply chain and development security",
        module: "dependencies",
        explanation:
          "Article 21(2) lists supply chain security and security in the acquisition, development and maintenance of systems among the measures. dependencies flags wildcard versions, deprecated packages and missing lockfiles across the major package ecosystems.",
        source: "https://eur-lex.europa.eu/eli/dir/2022/2555/oj",
      },
      {
        // DORA Article 9(3)(a): ensure the security of the means of transfer of data.
        clause: "DORA Article 9(3)(a): security of the means of transfer of data",
        module: "tlsSecurity",
        explanation:
          "TLS Security flags rejectUnauthorized: false, NODE_TLS_REJECT_UNAUTHORIZED=0 and Python verify=False, which switch off the certificate checks that protect data in transit.", // merjax:allow-static-scan — product copy naming the pattern the rule detects; no TLS call
        source: "https://eur-lex.europa.eu/eli/reg/2022/2554/oj",
      },
    ],
    useCases: [
      "A SaaS team preparing for a data protection audit after a customer asks for a DPIA",
      "A financial entity inside DORA's scope, which has applied since 17 January 2025",
      "An online shop that wants personal data out of its logs and client bundles",
    ],
    countryCaveats: [
      "NIS2 is a directive: each member state transposes it into national law, and the deadline was 17 October 2024. Penalties and timelines differ, so check your national law.",
      "GateTest does not check where your data is stored or processed. Where data lives and which transfers apply are outside what a code scan can see.",
    ],
    sources: [
      { label: "EUR-Lex: GDPR, Regulation (EU) 2016/679", url: "https://eur-lex.europa.eu/eli/reg/2016/679/oj" },
      { label: "EUR-Lex: NIS2, Directive (EU) 2022/2555", url: "https://eur-lex.europa.eu/eli/dir/2022/2555/oj" },
      { label: "EUR-Lex: DORA, Regulation (EU) 2022/2554", url: "https://eur-lex.europa.eu/eli/reg/2022/2554/oj" },
    ],
    ogLocale: "en_GB",
  },
  {
    slug: "australia",
    name: "Australia",
    flag: "AU",
    primaryRegulation: "Privacy Act 1988 and the Essential Eight",
    // Primary source: OAIC, Australian Privacy Principles.
    regulationLink: "https://www.oaic.gov.au/privacy/australian-privacy-principles",
    metaTitle: "GateTest for Australia: Privacy Act and Essential Eight",
    metaDescription:
      "Code-level findings for Australian teams under the Privacy Act 1988 and the Essential Eight: committed secrets, personal data in logs, TLS and dependencies.",
    whyGateTestFits:
      `The Privacy Act 1988 sets the duty to protect personal information, and the ASD's Essential Eight is the mitigation baseline Australian organisations are measured against. GateTest's ${TOTAL_MODULES} modules report the secret, logging, transport and dependency findings in code that bear on both.`,
    topThreeModules: ["secrets", "dependencies", "tlsSecurity"],
    complianceBullets: [
      {
        // APP 11.1: take reasonable steps to protect personal information from misuse, interference and loss, and from unauthorised access, modification or disclosure.
        clause: "Australian Privacy Principle 11.1: security of personal information",
        module: "secrets",
        explanation:
          "APP 11.1 asks entities to take reasonable steps to protect personal information from misuse, interference, loss and unauthorised access. A credential committed to a repository is an avoidable exposure; secrets flags it before merge.",
        source: "https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-11-app-11-security-of-personal-information",
      },
      {
        // APP 11.1 also covers data in transit; the OAIC guide to securing personal information lists encryption.
        clause: "Australian Privacy Principle 11.1: protection in transit",
        module: "tlsSecurity",
        explanation:
          "TLS Security flags rejectUnauthorized: false, NODE_TLS_REJECT_UNAUTHORIZED=0 and Python verify=False, which switch off the certificate checks that protect personal information in transit.", // merjax:allow-static-scan — product copy naming the pattern the rule detects; no TLS call
        source: "https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-11-app-11-security-of-personal-information",
      },
      {
        // APP 11.2: destroy or de-identify personal information that is no longer needed.
        clause: "Australian Privacy Principle 11.2: destroying or de-identifying information",
        module: "logPii",
        explanation:
          "APP 11.2 asks entities to destroy or de-identify personal information they no longer need. Personal information written into application logs is easy to forget and slow to clean up; Log PII flags log calls that write it.",
        source: "https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-11-app-11-security-of-personal-information",
      },
      {
        // Essential Eight strategy: patch applications.
        clause: "Essential Eight: patch applications",
        module: "dependencies",
        explanation:
          "The Essential Eight includes patching applications. GateTest sees your application's dependencies, not your servers or desktops: dependencies flags wildcard and latest pins, deprecated packages and missing lockfiles across major package ecosystems.",
        source: "https://www.cyber.gov.au/resources-business-and-government/essential-cyber-security/essential-eight",
      },
    ],
    useCases: [
      "A Sydney SaaS team answering a customer's security questionnaire on personal information",
      "A Melbourne health-tech team that handles sensitive personal information",
      "A Brisbane team working through the Essential Eight and wanting the application-level findings",
    ],
    countryCaveats: [
      "The Essential Eight is the ASD's framework with its own maturity model. GateTest reports technical findings and issues no maturity rating.",
      "Some Australian data sets carry location rules, for example section 77 of the My Health Record Act 2012 on holding records outside Australia. GateTest does not check where your data is stored.",
    ],
    sources: [
      { label: "OAIC: Australian Privacy Principles", url: "https://www.oaic.gov.au/privacy/australian-privacy-principles" },
      { label: "OAIC: APP 11, security of personal information", url: "https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-11-app-11-security-of-personal-information" },
      { label: "ASD: Essential Eight", url: "https://www.cyber.gov.au/resources-business-and-government/essential-cyber-security/essential-eight" },
      { label: "Federal Register of Legislation: My Health Records Act 2012", url: "https://www.legislation.gov.au/C2012A00063/latest/text" },
    ],
    ogLocale: "en_AU",
  },
  {
    slug: "new-zealand",
    name: "New Zealand",
    flag: "NZ",
    primaryRegulation: "Privacy Act 2020 and the NZISM",
    // Primary source: legislation.govt.nz, Privacy Act 2020.
    regulationLink: "https://www.legislation.govt.nz/act/public/2020/0031/latest/LMS23223.html",
    metaTitle: "GateTest for New Zealand: Privacy Act 2020 and NZISM",
    metaDescription:
      "Code-level findings for New Zealand teams under the Privacy Act 2020 and the NZISM: committed secrets, logs, web security headers and dependency hygiene.",
    whyGateTestFits:
      `The Privacy Act 2020 sets the rules for personal information in New Zealand, and the NZISM is the security manual for government agencies. GateTest's ${TOTAL_MODULES} modules report the code-level findings behind both. GateTest's terms are governed by New Zealand law.`,
    topThreeModules: ["secrets", "logPii", "webHeaders"],
    complianceBullets: [
      {
        // Privacy Act 2020 section 22, information privacy principle 5: storage and security of personal information.
        clause: "Privacy Act 2020, IPP 5: storage and security of personal information",
        module: "secrets",
        explanation:
          "IPP 5 asks agencies to protect personal information with reasonable security safeguards. A credential committed to a repository is an avoidable exposure; secrets flags it before merge.",
        source: "https://www.legislation.govt.nz/act/public/2020/0031/latest/LMS23223.html",
      },
      {
        clause: "Privacy Act 2020, IPP 5: personal information in logs",
        module: "logPii",
        explanation:
          "Log PII flags personal data written to console, logger, structlog or pino calls, including JSON.stringify(req.body) and template-string interpolation of passwords and tokens.",
        source: "https://www.legislation.govt.nz/act/public/2020/0031/latest/LMS23223.html",
      },
      {
        // Privacy Act 2020 section 114 (notify the Commissioner) and section 115 (notify affected individuals) for notifiable privacy breaches.
        clause: "Privacy Act 2020, sections 114 and 115: notifiable privacy breaches",
        module: "errorSwallow",
        explanation:
          "You can only notify a breach you know about. Error Swallow flags empty catch blocks, .catch(() => {}) on promise chains and callbacks that ignore err, the shapes that let a failure pass unseen.",
        source: "https://www.legislation.govt.nz/act/public/2020/0031/latest/LMS23223.html",
      },
      {
        // NZISM section 14.5, Web Application Development.
        clause: "NZISM section 14.5: web application development",
        module: "webHeaders",
        explanation:
          "NZISM 14.5 asks that security mechanisms are built into web applications by design. Web Headers flags a CSP that allows unsafe-eval or unsafe-inline, missing or short HSTS, wildcard CORS with credentials and a missing X-Content-Type-Options header.",
        source: "https://nzism.gcsb.govt.nz/ism-document/pdf/Section/15160",
      },
      {
        // NZISM section 12.4, Product Patching and Updating.
        clause: "NZISM section 12.4: product patching and updating",
        module: "dependencies",
        explanation:
          "NZISM 12.4 asks that security patches are applied in a timely way. GateTest sees your application's dependencies: dependencies flags wildcard and latest pins, deprecated packages and missing lockfiles, which make patching harder to do and to prove.",
        source: "https://nzism.gcsb.govt.nz/ism-document/pdf/Section/14530",
      },
    ],
    useCases: [
      "A Wellington supplier to government agencies that work to the NZISM",
      "An Auckland fintech preparing for a privacy review of how it stores personal information",
      "A Christchurch SaaS team selling to New Zealand public-sector buyers",
    ],
    countryCaveats: [
      "The NZISM is the manual for New Zealand government agencies, and others adopt it voluntarily. GateTest does not certify or accredit a system against it.",
      "The Privacy Act 2020 can reach an overseas business that carries on business in New Zealand, so a team outside New Zealand may still be covered. Check the Act or the Privacy Commissioner's guidance.",
    ],
    sources: [
      { label: "legislation.govt.nz: Privacy Act 2020", url: "https://www.legislation.govt.nz/act/public/2020/0031/latest/LMS23223.html" },
      { label: "NZISM: web application development (14.5)", url: "https://nzism.gcsb.govt.nz/ism-document/pdf/Section/15160" },
      { label: "NZISM: product patching and updating (12.4)", url: "https://nzism.gcsb.govt.nz/ism-document/pdf/Section/14530" },
      { label: "Office of the Privacy Commissioner: breach management", url: "https://privacy.org.nz/responsibilities/poupou-matatapu-doing-privacy-well/breach-management/" },
    ],
    ogLocale: "en_NZ",
  },
  {
    slug: "singapore",
    name: "Singapore",
    flag: "SG",
    primaryRegulation: "PDPA and the MAS TRM Guidelines",
    // Primary source: Singapore Statutes Online, Personal Data Protection Act 2012.
    regulationLink: "https://sso.agc.gov.sg/Act/PDPA2012",
    metaTitle: "GateTest for Singapore: PDPA and MAS TRM code findings",
    metaDescription:
      "Code-level findings for Singapore teams under the PDPA and the MAS Technology Risk Management Guidelines: secrets, TLS, cookies, SSRF and dependencies.",
    whyGateTestFits:
      `The PDPA sets protection obligations for organisations holding personal data, and MAS expects regulated financial institutions to follow its Technology Risk Management Guidelines. GateTest's ${TOTAL_MODULES} modules report the secret, transport, session and dependency findings in code that bear on both.`,
    topThreeModules: ["secrets", "tlsSecurity", "dependencies"],
    complianceBullets: [
      {
        // PDPA section 24: protection obligation; reasonable security arrangements.
        clause: "PDPA section 24: protection obligation",
        module: "secrets",
        explanation:
          "Section 24 requires reasonable security arrangements to protect personal data. A credential committed to a repository is an avoidable exposure; secrets flags AWS-style keys, payment keys, GitHub tokens, JWTs and private keys before they merge.",
        source: "https://sso.agc.gov.sg/Act/PDPA2012",
      },
      {
        clause: "PDPA section 24: session cookie settings",
        module: "cookieSecurity",
        explanation:
          "Cookie Security flags httpOnly: false, secure: false, weak session secrets such as changeme and keyboard cat, and Python SESSION_COOKIE_HTTPONLY = False.",
        source: "https://sso.agc.gov.sg/Act/PDPA2012",
      },
      {
        clause: "PDPA section 24: third-party packages",
        module: "dependencies",
        explanation:
          "Packages your code pulls in are part of the system that holds the data. dependencies flags wildcard versions, deprecated packages and missing lockfiles across npm, pip, Poetry, go.mod, Cargo, Bundler, Composer, Maven and Gradle.",
        source: "https://sso.agc.gov.sg/Act/PDPA2012",
      },
      {
        // PDPA section 26D: notify the PDPC no later than 3 calendar days after assessing a breach as notifiable.
        clause: "PDPA section 26D: notifying a data breach",
        module: "errorSwallow",
        explanation:
          "A notifiable breach must be reported to the PDPC within 3 calendar days of assessing it as notifiable. Error Swallow flags empty catch blocks, swallowed promise rejections and callbacks that drop err, the shapes that let a failure pass unseen.",
        source: "https://www.pdpc.gov.sg/Report-Data-Breach/Before-You-Report-A-Data-Breach-3/Info",
      },
      {
        // MAS TRM Guidelines (January 2021), section 6: software application development and management.
        clause: "MAS TRM Guidelines, section 6: software application development",
        module: "ssrf",
        explanation:
          "Section 6 covers secure coding and application security testing for financial institutions. ssrf follows request-controlled values to outbound fetch, axios, got and http.request calls and flags hardcoded cloud-metadata addresses.",
        source: "https://www.mas.gov.sg/regulation/guidelines/technology-risk-management-guidelines",
      },
    ],
    useCases: [
      "A Singapore fintech inside the MAS Technology Risk Management Guidelines",
      "A regional SaaS team that holds Singapore residents' personal data",
      "A vendor that sells to Singapore public-sector or financial-sector buyers",
    ],
    countryCaveats: [
      "The PDPA has no certification a code scanner could issue. GateTest reports technical findings; whether your arrangements are reasonable is for you and your advisers to judge.",
      "The MAS TRM Guidelines apply to financial institutions that MAS regulates. A team outside that group can still use the same findings as a benchmark.",
    ],
    sources: [
      { label: "Singapore Statutes Online: Personal Data Protection Act 2012", url: "https://sso.agc.gov.sg/Act/PDPA2012" },
      { label: "PDPC: notifying a data breach", url: "https://www.pdpc.gov.sg/Report-Data-Breach/Before-You-Report-A-Data-Breach-3/Info" },
      { label: "MAS: Technology Risk Management Guidelines", url: "https://www.mas.gov.sg/regulation/guidelines/technology-risk-management-guidelines" },
    ],
    ogLocale: "en_SG",
  },
  {
    slug: "canada",
    name: "Canada",
    flag: "CA",
    primaryRegulation: "PIPEDA and provincial privacy laws",
    // Primary source: Office of the Privacy Commissioner of Canada, PIPEDA.
    regulationLink: "https://www.priv.gc.ca/en/privacy-topics/privacy-laws-in-canada/the-personal-information-protection-and-electronic-documents-act-pipeda/",
    metaTitle: "GateTest for Canada: PIPEDA and provincial privacy law",
    metaDescription:
      "Code-level findings for Canadian teams under PIPEDA and provincial privacy law: committed secrets, personal data in logs, cookies and dependency hygiene.",
    whyGateTestFits:
      `PIPEDA is the federal baseline for personal information held by private-sector organisations, with Quebec, British Columbia and Alberta laws alongside it. GateTest's ${TOTAL_MODULES} modules report the code-level findings behind the safeguards principle: committed secrets, personal data in logs, session cookies and dependency hygiene.`,
    topThreeModules: ["secrets", "logPii", "dependencies"],
    complianceBullets: [
      {
        // PIPEDA Schedule 1, clause 4.7: safeguards; 4.7.3 lists physical, organizational and technological measures.
        clause: "PIPEDA Schedule 1, clause 4.7: safeguards",
        module: "secrets",
        explanation:
          "Clause 4.7 asks organisations to protect personal information with safeguards that fit its sensitivity, including technological measures. A credential committed to a repository is an avoidable exposure; secrets flags keys, tokens, private keys and password-bearing database URLs before they merge.",
        source: "https://laws-lois.justice.gc.ca/eng/acts/p-8.6/",
      },
      {
        clause: "PIPEDA Schedule 1, clause 4.7.3: technological measures for sessions",
        module: "cookieSecurity",
        explanation:
          "Cookie Security flags httpOnly: false, secure: false and weak session secrets such as changeme, default and mysecret across Express, Next.js, FastAPI, Starlette and Django.",
        source: "https://laws-lois.justice.gc.ca/eng/acts/p-8.6/",
      },
      {
        clause: "PIPEDA Schedule 1, clause 4.7.1: protection against unauthorized access",
        module: "dependencies",
        explanation:
          "Packages your code pulls in are part of the system that holds the data. dependencies flags deprecated packages, wildcard and latest pins and missing lockfiles across the major ecosystems.",
        source: "https://laws-lois.justice.gc.ca/eng/acts/p-8.6/",
      },
      {
        // PIPEDA section 10.1: report breaches of security safeguards that pose a real risk of significant harm.
        clause: "PIPEDA section 10.1: breaches of security safeguards",
        module: "logPii",
        explanation:
          "PIPEDA covers breach reporting for security safeguards that pose a real risk of significant harm. Personal data written into logs widens what a breach exposes; Log PII flags log calls that write it.",
        source: "https://www.priv.gc.ca/en/privacy-topics/privacy-laws-in-canada/the-personal-information-protection-and-electronic-documents-act-pipeda/",
      },
      {
        clause: "PIPEDA section 10.1: noticing a breach",
        module: "errorSwallow",
        explanation:
          "You can only report a breach you know about. Error Swallow flags empty catch blocks, swallowed promise rejections and callbacks that drop err, the shapes that let a failure pass unseen.",
        source: "https://www.priv.gc.ca/en/privacy-topics/privacy-laws-in-canada/the-personal-information-protection-and-electronic-documents-act-pipeda/",
      },
    ],
    useCases: [
      "A Toronto SaaS team that holds consumer personal information across provinces",
      "A Vancouver health-tech team working through provincial health and privacy rules",
      "A Montreal team preparing for Quebec's privacy law alongside PIPEDA",
    ],
    countryCaveats: [
      "Provincial laws sit alongside PIPEDA: Quebec's Law 25, British Columbia's and Alberta's PIPA, and Ontario's PHIPA for health information. Which applies to you depends on your activity and province.",
      "Bill C-26 lapsed in January 2025. Its successor, Bill C-8, an Act respecting cyber security, received royal assent on 15 June 2026 (S.C. 2026, c. 9). Read the Act and its in-force dates to see whether it reaches you; GateTest makes no claim about it.",
    ],
    sources: [
      { label: "OPC: PIPEDA", url: "https://www.priv.gc.ca/en/privacy-topics/privacy-laws-in-canada/the-personal-information-protection-and-electronic-documents-act-pipeda/" },
      { label: "Justice Laws: PIPEDA (S.C. 2000, c. 5)", url: "https://laws-lois.justice.gc.ca/eng/acts/p-8.6/" },
      { label: "LEGISinfo: Bill C-8, 45th Parliament", url: "https://www.parl.ca/legisinfo/en/bill/45-1/c-8" },
    ],
    ogLocale: "en_CA",
  },
];

export function getAllCountrySlugs(): string[] {
  return COUNTRIES.map((c) => c.slug);
}

export function getCountryBySlug(slug: string): Country | undefined {
  return COUNTRIES.find((c) => c.slug === slug);
}

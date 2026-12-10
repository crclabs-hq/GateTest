Status: decided 2026-12-10 (D-C4); D-C1 prices + these additions are the approved ladder

# GateTest Pricing Proposal

Dec 10, 2026 · @CRaig Canty

GateTest's approved price ladder (decision D-C1, 9 December 2026) sits at market rate: below Aikido, GitHub, Semgrep and Snyk on price, and aiming above them on precision. This doc checks that ladder against competitors and recommends four additions so it keeps its value as customers grow. The website and checkout still show the older prices; the ladder goes live through the product catalog (GT-C.3) and the live Stripe cutover (D-C2).

## Competitor pricing

Most competitors charge $25–$75 per developer per month for one or two parts of what GateTest covers, and enterprise deals run $50,000–$65,000 a year. Several are cutting prices: Semgrep cut its Teams plans by up to 25% in 2026 ([PricingSaaS](https://pricingsaas.com/companies/semgrep/diffs/2026W10)).

| Tool | What it covers | List price (USD) |
| --- | --- | --- |
| [Snyk Team](https://snyk.io/pricing/) | Security scanning | $25 per developer a month; capped at 10 developers per organisation ([dev.to](https://dev.to/rahulxsingh/is-snyk-worth-the-cost-complete-pricing-breakdown-for-2026-39m1)) |
| [Snyk Ignite](https://snyk.io/pricing/) | Mid-size teams | $1,260 per developer a year (about $105 a month) |
| [GitHub Secret Protection + Code Security](https://github.blog/changelog/2025-04-01-github-advanced-security-is-here-for-github-team-organizations) | Secrets plus code scanning | $19 + $30 = $49 per committer a month |
| [Semgrep Teams](https://toolradar.com/tools/semgrep/pricing) | Code, dependencies, secrets | $30 + $30 + $15 = $75 per contributor a month for all three |
| [CodeRabbit](https://academy.techpresso.co/reviews/is-coderabbit-worth-it) | AI review only | $24, $48 or $72 per developer a month (annual) |
| [Aikido](https://www.codeant.ai/blogs/aikido-security-pricing) | All-in-one | $350, $700 or $1,050 a month with 10 users included; pentests from $4,000 each |

**Enterprise deal sizes:** the median Semgrep buyer pays $54,000 a year ([Vendr](https://www.vendr.com/marketplace/semgrep)), and 50 developers on Snyk Ignite list at $63,000 a year ([Ciphers Security](https://cipherssecurity.com/snyk-pricing-explained-2026/)).

## The approved ladder (D-C1)

Four flat organisation subscriptions with no per-seat charge, five one-time audits and a set of paid packs. Prices are USD, excluding tax.

| Type | Item | Price |
| --- | --- | --- |
| Org subscription | Starter | $149 a month |
| Org subscription | Growth | $399 a month |
| Org subscription | Scale | $899 a month |
| Org subscription | Enterprise | From $2,000 a month, under an MSA |
| One-time audit | Web or WordPress | $39 |
| One-time audit | Quick | $49 |
| One-time audit | Full | $149 |
| One-time audit | Scan + Fix | $299 |
| One-time audit | Forensic | $599 |
| Monthly packs | Account-catalog packs | $99, $199 or $299 a month |
| M&A packs | Technical Due Diligence and License Review; Data Room and Board Brief | $4,900 each, $7,900 as a bundle |

The catalog lists 12 packs, including an AI-built app pre-launch audit, a cloud IaC and supply-chain audit, an AI agent-policy audit and two WordPress plugin checks. Which monthly price each pack takes is not set yet.

**Against competitors:** Starter is under half Aikido's cheapest paid plan ($350 a month). Enterprise from $2,000 a month is $24,000 a year, below the median Semgrep deal ($54,000) and Snyk Ignite for 50 developers ($63,000).

## Recommended additions

These are proposals for decision; none is in the repo yet.

1. **Cap active committers per tier.** With flat pricing and no cap, a 300-developer company could pay Scale's $899 a month, about $3 per developer. Suggested caps: Starter up to 10, Growth up to 30, Scale up to 60, Enterprise above 60. At each cap that works out to about $13–$15 per committer a month, still below every incumbent.
2. **Size Enterprise above its floor.** Keep from $2,000 a month for up to 100 committers, then quote by size.
3. **List the Sovereign Appliance separately**, from $100,000 a year and quoted, for customers who need GateTest running entirely on their own infrastructure.
4. **Define what each tier includes**, since the repo does not yet. Suggested split:
   - Starter: the full gate on every push and PR, PR comments, hosted history
   - Growth: plus fix PRs with a monthly AI allowance, the No-Slop gate and SBOM
   - Scale: plus Forensic analysis, the CISO report, live-site probes, single sign-on and audit logs
   - Enterprise: plus an MSA, a service-level agreement, custom rules and volume terms

The $599 Forensic audit can stay as it is: high-value due-diligence work already sits in the $4,900 M&A packs.

## Cost for a 20-developer team

At 20 developers, GateTest Growth costs well under half of the cheapest incumbent option, which makes switching an easy decision; the committer caps protect the upside as teams grow.

| Option | Annual cost (USD) | Notes |
| --- | --- | --- |
| Snyk Ignite | about $25,200 | Team plan not allowed above 10 developers |
| Semgrep, all three products | about $18,000 | Code, dependencies and secrets only |
| GitHub Secret Protection + Code Security | about $11,800 | No quality, accessibility or performance checks, no fix PRs |
| GateTest Growth, monthly | $4,788 | Flat organisation price |
| GateTest Growth, annual prepay | $3,990 | Two months free (GT-C.11) |

## Rules for holding the price

1. **Never discount the list price.** The only standing discount is annual prepay at two months free, which GT-C.11 already plans.
2. **When a buyer pushes back, add value, not discounts:** onboarding help, extra AI allowance, or a longer pilot.
3. **Let revenue grow with the customer** through the committer caps, so a growing team moves up a tier rather than staying on Starter.
4. **Test the Enterprise and Appliance numbers with real buyers** in the first 3–5 enterprise conversations before printing them.

The competitor table above can serve as the dated, sourced price table the incumbent cost calculator (GT-C.10) needs.

**Repo sources**, read 10 December 2026 from the local copy of the repo: decision D-C1 in `docs/plans/build-plan.json`, and the pack list in `website/app/data/pack-catalog.json`.

## Sources

Competitor prices as listed in 2026: [Snyk](https://snyk.io/pricing/), [GitHub changelog](https://github.blog/changelog/2025-04-01-github-advanced-security-is-here-for-github-team-organizations), [Semgrep via Toolradar](https://toolradar.com/tools/semgrep/pricing), [Semgrep price cut via PricingSaaS](https://pricingsaas.com/companies/semgrep/diffs/2026W10), [Semgrep deal size via Vendr](https://www.vendr.com/marketplace/semgrep), [CodeRabbit via Techpresso](https://academy.techpresso.co/reviews/is-coderabbit-worth-it), [Aikido via CodeAnt](https://www.codeant.ai/blogs/aikido-security-pricing), [Snyk team cap via dev.to](https://dev.to/rahulxsingh/is-snyk-worth-the-cost-complete-pricing-breakdown-for-2026-39m1), [Snyk Ignite cost via Ciphers Security](https://cipherssecurity.com/snyk-pricing-explained-2026/).

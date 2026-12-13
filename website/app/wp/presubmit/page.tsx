import { MarketingPage, Block } from "../../components/marketing/MarketingPage";
import { contentMetadata } from "@/app/lib/seo/schema";
import { WpPresubmitForm } from "./WpPresubmitForm";

export const metadata = contentMetadata({ title: "WordPress.org Plugin Pre-Submit Validator — GateTest", description: "Upload a WordPress plugin .zip archive to check for documented WordPress.org review-team rejections, security issues, and missing headers before submission.", path: "/wp/presubmit" });

export default function WordPressPresubmitPage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "WordPress", path: "/wp" }, { name: "Plugin pre-submit" }]}
      hero={{ badge: "WordPress.org pre-submit", title: "Check your plugin ZIP before review.", lede: "Upload your release .zip. GateTest runs the WordPress.org pre-submit validator over your PHP files and readme.txt and reports every finding with file, line, guideline, and fix.", audience: "WordPress plugin authors preparing a submission or update. No account required.", primary: { label: "Upload a plugin ZIP", href: "#presubmit" }, secondary: { label: "Scan a live WordPress site", href: "/wp" }, visual: <div id="presubmit" className="mk-visual mk-glass" style={{ padding: "clamp(16px, 2vw, 28px)" }}><WpPresubmitForm /></div> }}
      proof={{ figures: [{ value: "4", label: "honest verdicts: passed, advisory, blocked, not checked" }, { value: "10 MiB", label: "maximum uploaded .zip archive size" }, { value: "0", label: "accounts needed; temporary archives are removed after the check" }], source: <>Runs the same validator shipped in the CLI: <code>gatetest wp-presubmit plugin.zip</code>.</> }}
      faq={[
        { q: "Is my plugin archive stored?", a: "No. Each upload is extracted in a temporary directory for the check and deleted right after the response is built." },
        { q: "What does NOT CHECKED mean?", a: "If the archive is corrupt, exceeds safety limits, contains symlinks or path traversal, or has no readable PHP files, GateTest reports NOT CHECKED instead of passing." },
        { q: "Can I run the same check in CI?", a: "Yes. Run gatetest wp-presubmit path/to/plugin.zip --json in your build pipeline." },
      ]}
      closing={{ title: "Check before you upload to WordPress.org.", body: "Upload a release .zip above or scan your live WordPress site.", primary: { label: "Upload a plugin ZIP", href: "#presubmit" }, secondary: { label: "Scan a live WordPress site", href: "/wp" }, buy: false }}
    >
      <Block title="What the pre-submit check inspects">
        <p className="mk-prose">GPL-compatible licence headers, ABSPATH direct-access guards, unescaped echo output, unsanitised request inputs, generic unprefixed function or option names, remote CDN asset enqueues, bundled jQuery copies, text-domain mismatches, obfuscated eval payloads, direct wp-load includes, and readme.txt Stable tag and Tested up to headers.</p>
      </Block>
    </MarketingPage>
  );
}

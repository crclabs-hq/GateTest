import Link from "next/link";
import NotifySignup from "../NotifySignup";
import { NPM_CLI_URL, CLI_QUICK_COMMAND } from "../../lib/distribution";

/**
 * "Follow the build": the three ways to keep up that really exist. The
 * pen-testing sign-up posts to /api/notify with the `pentest` topic
 * (lib/notify-store.js VALID_TOPICS); the changelog is generated from the
 * merge history; the CLI is on npm. No other list, newsletter or date.
 */
export function HomeFollow() {
  return (
    <section id="follow" className="hm-section hm-follow" aria-labelledby="hm-follow-h">
      <div className="hm-in">
        <h2 id="hm-follow-h" className="hm-h2 hm-h2-wide">Follow the build.</h2>
        <p className="hm-lede">You are early, and that is a good place to be. Here is how to keep up with what ships.</p>
        <ul className="hm-follow-grid">
          <li className="hm-plate hm-follow-card">
            <h3>Hear when it opens</h3>
            <p>Pen testing is its own product, with consent first. Leave one address and we send one email when it opens.</p>
            <NotifySignup
              topic="pentest"
              label="Email me when pen testing opens"
              note="One email, only when it opens. Nothing else."
              recordedText="Recorded. You will get one email when pen testing opens."
              buttonLabel="Notify me"
            />
            <Link className="hm-prod-cta" href="/coming">See everything on the way</Link>
          </li>
          <li className="hm-plate hm-follow-card">
            <h3>Read what shipped</h3>
            <p>The changelog is generated from the merge history, so it lists what changed and when, nothing more.</p>
            <Link className="hm-prod-cta" href="/changelog">Open the changelog</Link>
          </li>
          <li className="hm-plate hm-follow-card">
            <h3>Take it with you</h3>
            <p>The CLI is on npm. Run it from any terminal or CI, and update by running it again.</p>
            <code className="hm-follow-cmd">{CLI_QUICK_COMMAND}</code>
            <a className="hm-prod-cta" href={NPM_CLI_URL} rel="noopener noreferrer">View on npm</a>
          </li>
        </ul>
      </div>
    </section>
  );
}

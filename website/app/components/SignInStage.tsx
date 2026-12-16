import type { ReactNode } from "react";
import "@/app/login/sign-in.css";

/** What an account holds, said once beside every sign-in screen. Each line is a thing the product does today. */
const FACTS: [string, string][] = [
  ["Your scans, kept", "Scans you run while signed in are saved to your history with their reports."],
  ["Plans and packs in one place", "Your account shows what is active and opens the billing portal."],
  ["Only what sign-in needs", "A provider is asked for your login and e-mail address. No repository access is requested."],
];

/** The stage every sign-in page stands on: the door render and the account facts on the left, one glass plate on the right. */
export function SignInStage({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="si-stage">
      <div className="si-grid">
        <div>
          <p className="si-eyebrow">Your account</p>
          <p className="si-lede">One door to everything you run.</p>
          <ul className="si-facts">{FACTS.map(([t, d]) => <li key={t}><strong>{t}</strong>{d}</li>)}</ul>
        </div>
        <div className="si-plate">
          {children}
          {footer && <div className="si-foot">{footer}</div>}
        </div>
      </div>
    </div>
  );
}

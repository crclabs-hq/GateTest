import { ConsoleRoot } from "./ConsoleRoot";
import { OverviewView } from "./overview/OverviewView";

/** What /admin renders when GATETEST_CONSOLE=1. ConsoleRoot re-checks the flag and the session. */
export function ConsoleOverviewPage() {
  return (
    <ConsoleRoot>
      <OverviewView />
    </ConsoleRoot>
  );
}

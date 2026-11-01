import type { ReactNode } from "react";
import { ConsoleRoot } from "./ConsoleRoot";

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return <ConsoleRoot>{children}</ConsoleRoot>;
}

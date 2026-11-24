import type { Metadata } from "next";
import DashboardNav from "./DashboardNav";
import "../components/report/report.css";
import "../components/panel/panel.css";

export const metadata: Metadata = {
  title: "My Scans — GateTest",
  description: "View your GateTest scan history and results.",
};

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // One ground glow for the sub-navigation and the page under it (the report kit's .rp).
  return (
    <div className="rp flex flex-col">
      <DashboardNav />
      {children}
    </div>
  );
}

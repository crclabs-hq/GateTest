import type { Metadata } from "next";
import DashboardNav from "./DashboardNav";

export const metadata: Metadata = {
  title: "My Scans — GateTest",
  description: "View your GateTest scan history and results.",
};

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="flex-1 flex flex-col bg-background">
      <DashboardNav />
      {children}
    </div>
  );
}

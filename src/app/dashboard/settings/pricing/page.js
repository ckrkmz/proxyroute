import { redirect } from "next/navigation";

// Pricing moved into the dashboard shell.
export default function LegacyPricingSettings() {
  redirect("/dashboard/pricing");
}

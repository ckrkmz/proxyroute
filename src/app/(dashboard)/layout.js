import { DashboardLayout } from "@/shared/components";

import DashboardKeyAuthProvider from "@/shared/components/DashboardKeyAuth";
import DashboardSessionActivity from "@/shared/components/DashboardSessionActivity";
import { dashboardPageRole } from "@/lib/auth/dashboardPageRole";

export default async function DashboardRootLayout({ children }) {
  return (
    <DashboardLayout role={await dashboardPageRole()}>
      <DashboardKeyAuthProvider>
        <DashboardSessionActivity />
        {children}
      </DashboardKeyAuthProvider>
    </DashboardLayout>
  );
}


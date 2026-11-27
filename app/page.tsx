import { Suspense } from "react";
import Loading from "./loading";
import DashboardClient from "./dashboard/DashboardClient";

export default function HomePage() {
  return (
    <Suspense fallback={<Loading />}>
      <div className="mx-auto w-full max-w-7xl min-w-0 px-3 sm:px-5">
        <DashboardClient />
      </div>
    </Suspense>
  );
}

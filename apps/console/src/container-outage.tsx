import { TriangleAlert } from "lucide-react";
import type { ContainerOutage, DeploymentReport, TenantFacts } from "phoebe-agent/contracts";
import { Button } from "~/components/ui/button";
import { age } from "./facts.ts";
import { tenantsOf } from "./report.ts";

/** What a page can run about a tenant's own container that is unavailable. */
export type ContainerFix = {
  /** Something runs on the install already. */
  busy: boolean;
  /** `phoebe start`, which also works while the deployment runs. */
  onStart: () => void;
  /** `phoebe stop` and then `phoebe start`. */
  onRestart: () => void;
};

/** The tenants of `report` whose own container is unavailable. */
export function tenantsWithoutContainer(
  report: DeploymentReport,
): { tenant: TenantFacts; outage: ContainerOutage }[] {
  return tenantsOf(report).flatMap((tenant) =>
    tenant.container ? [{ tenant, outage: tenant.container }] : [],
  );
}

/** Why one tenant's own container is unavailable, and how to fix it. */
export function ContainerOutageCard({
  tenant,
  outage,
  now,
  fix,
}: {
  tenant: string;
  outage: ContainerOutage;
  now: Date;
  fix?: ContainerFix;
}) {
  const startIsEnough = outage.reason === "not-answering";
  return (
    <section className="fixable" aria-label={`The container of ${tenant} is unavailable`}>
      <h2>
        <TriangleAlert size={15} aria-hidden="true" />
        The container of {tenant} is unavailable
      </h2>
      <p>{outage.problem}</p>
      <p>{outage.fix}</p>
      <p className="muted">
        Down for {age(outage.since, now)}. This tenant starts no units until its container is back.
      </p>
      {fix === undefined ? null : (
        <Button
          size="sm"
          disabled={fix.busy}
          title={
            startIsEnough
              ? "Runs phoebe start. Other tenants keep working."
              : "Runs phoebe stop, which lets units finish, and then phoebe start. This stops every tenant."
          }
          onClick={startIsEnough ? fix.onStart : fix.onRestart}
        >
          {startIsEnough ? "Start the container" : "Stop and start Phoebe"}
        </Button>
      )}
    </section>
  );
}

/** One card for each tenant whose own container is unavailable. */
export function ContainerOutages({
  report,
  now,
  fix,
}: {
  report: DeploymentReport;
  now: Date;
  fix?: ContainerFix;
}) {
  return tenantsWithoutContainer(report).map(({ tenant, outage }) => (
    <ContainerOutageCard
      key={tenant.id}
      tenant={tenant.slug ?? tenant.path}
      outage={outage}
      now={now}
      {...(fix === undefined ? {} : { fix })}
    />
  ));
}

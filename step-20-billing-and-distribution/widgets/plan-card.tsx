/**
 * PlanCard: the widget for get_my_plan (step 20).
 *
 * It shows the plan and the units used. It holds no price list, no checkout and no card field:
 * the button asks the chat app to open a page in the user's own browser, and they pay there.
 */
import { useState } from "react";
import { formatNumber, isNumber, isObject, isString, Shell, useToolData, Waiting } from "./shared";
import { KpiCards } from "./ui";

interface PlanView {
  plan: string;
  unitsUsed: number;
  unitsPerMonth: number;
  resetsOn: string;
  reportMonthsMax: number;
  importOrdersMax: number;
  upgradeUrl: string | null;
}

function parsePlan(v: unknown): PlanView | null {
  if (!isObject(v) || !isString(v.plan) || !isString(v.resetsOn)) return null;
  const { unitsUsed, unitsPerMonth, reportMonthsMax, importOrdersMax } = v;
  if (!isNumber(unitsUsed) || !isNumber(unitsPerMonth) || !isNumber(reportMonthsMax) || !isNumber(importOrdersMax)) return null;
  return { plan: v.plan, resetsOn: v.resetsOn, unitsUsed, unitsPerMonth, reportMonthsMax, importOrdersMax, upgradeUrl: isString(v.upgradeUrl) ? v.upgradeUrl : null };
}

export function PlanCard() {
  const { app, isConnected, connectError, data, problem } = useToolData("PlanCard", parsePlan);
  const [blocked, setBlocked] = useState(false);
  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;
  const left = Math.max(0, data.unitsPerMonth - data.unitsUsed);
  const url = data.upgradeUrl;
  return (
    <Shell title={`${data.plan} plan`} subtitle={`The count starts again on ${data.resetsOn}.`}>
      {problem ? <p className="error" role="alert">{problem}</p> : null}
      <p>
        <strong>{formatNumber(data.unitsUsed)}</strong> of {formatNumber(data.unitsPerMonth)} units used, {formatNumber(left)} left.
      </p>
      <progress aria-label="Units used this month" max={data.unitsPerMonth} value={Math.min(data.unitsUsed, data.unitsPerMonth)} />
      <KpiCards
        title="What the plan covers"
        cards={[
          { label: "Months in one report", value: data.reportMonthsMax, unit: "count", change: null },
          { label: "Orders in one import", value: data.importOrdersMax, unit: "count", change: null },
        ]}
      />
      {url && app ? (
        <div className="row">
          <button
            type="button"
            onClick={() =>
              void app
                .openLink({ url })
                .then((r) => setBlocked(r.isError === true))
                .catch(() => setBlocked(true))
            }
          >
            Change plan (opens Stripe in your browser)
          </button>
        </div>
      ) : null}
      {blocked ? <p className="notice">Your chat app did not open the page. Ask in the chat for the link to change the plan.</p> : null}
    </Shell>
  );
}

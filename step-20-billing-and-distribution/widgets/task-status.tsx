/**
 * TaskStatus: the widget for generate_sales_report and get_report_status (step 14).
 *
 * It shows a report's progress and then the report itself. While the report is being built it
 * asks get_report_status again every few seconds, through the host, so the user sees real
 * stages (orders read so far), not a timer. In an app with MCP tasks the host follows the task
 * on its own and hands this widget the finished report.
 *
 * The widget has no Cancel button: cancelling is the task protocol's job (tasks/cancel), which
 * the chat app sends, and a widget can only call this server's tools.
 */
import { useEffect } from "react";
import { callTool, Shell, useToolData, Waiting } from "./shared";
import { parseReport, Report } from "./ui";

// Often enough to feel live; a hidden or forgotten widget stops after about five minutes.
const POLL_MS = 3000;
const MAX_POLLS = 100;

export function TaskStatus() {
  const { app, isConnected, connectError, data, problem, accept, setProblem } = useToolData("TaskStatus", parseReport);
  const reportId = data?.reportId;
  const moving = data?.status === "running" || data?.status === "waiting_confirmation";

  useEffect(() => {
    if (!app || !reportId || !moving) return;
    let stopped = false;
    let polls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (!stopped && polls++ < MAX_POLLS) timer = setTimeout(ask, POLL_MS);
    };
    const ask = async () => {
      try {
        const result = await callTool(app, "get_report_status", { report_id: reportId });
        if (!stopped) accept(result);
      } catch (error) {
        if (!stopped) setProblem(`Could not check the report: ${error instanceof Error ? error.message : String(error)}`);
      }
      // One question at a time: the next one starts only after this one is answered.
      next();
    };
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [app, reportId, moving, accept, setProblem]);

  if (!data) return <Waiting connected={isConnected} error={connectError} problem={problem} />;

  return (
    <Shell title="Sales report" subtitle={`${data.from} to ${data.to}`}>
      {problem ? <p className="error" role="alert">{problem}</p> : null}
      <Report title="Sales report" report={data} bare />
    </Shell>
  );
}

/**
 * The one entry point for all four widgets. They share one bundle (React, the ext-apps
 * App class and this code), so the Worker stores the script once instead of four times.
 * The page says which widget it is with <body data-widget="...">, set by the server for
 * each ui:// resource (src/widgets.ts).
 */
import type { ComponentType } from "react";
import { OrderForm } from "./order-form";
import { OrdersTable } from "./orders-table";
import { SalesChart } from "./sales-chart";
import { mount } from "./shared";
import { TaskStatus } from "./task-status";

const VIEWS: Record<string, ComponentType> = {
  "orders-table": OrdersTable,
  "sales-chart": SalesChart,
  "order-form": OrderForm,
  "task-status": TaskStatus,
};

const View = VIEWS[document.body.dataset.widget ?? ""];
mount(View ? <View /> : <p className="error">Unknown widget.</p>);

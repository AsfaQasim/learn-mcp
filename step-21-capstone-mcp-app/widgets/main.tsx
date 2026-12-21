/**
 * The one entry point for all four widgets. They share one bundle, so the Worker stores React once.
 * The page says which widget it is with <body data-widget="...">, set by the server (src/widgets.ts).
 */
import type { ComponentType } from "react";
import { Dashboard } from "./dashboard";
import { OrderCard } from "./order-card";
import { ReorderForm } from "./reorder-form";
import { mount } from "./shared";
import { StockTable } from "./stock-table";

const VIEWS: Record<string, ComponentType> = {
  "stock-table": StockTable,
  "reorder-form": ReorderForm,
  "order-card": OrderCard,
  dashboard: Dashboard,
};

const View = VIEWS[document.body.dataset.widget ?? ""];
mount(View ? <View /> : <p className="error">Unknown widget.</p>);

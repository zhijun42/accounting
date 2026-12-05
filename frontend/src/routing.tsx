import { createContext, useContext, useState } from "react";
import type { Filters, View } from "./models";
import { statusSchema } from "./models";

export const defaultFilters: Filters = {
  status: "all",
  period: "all",
  provider: "all",
  kind: "all",
  category: "all",
  q: "",
  page: 1,
};
export type RecordNavigation = { page: number; sort: "date" | "amount" };
export type OverviewNavigation = {
  month: string | undefined;
  year: string | undefined;
  day: number | null;
  expanded: string | null;
  child: string | null;
};
export type RouteState = OverviewNavigation & {
  view: View;
  categoryId: string | null;
  billId: string | null;
  filters: Filters;
  useMonthlyStatusDefault: boolean;
  records: RecordNavigation;
  dailyRecords: RecordNavigation;
  found: boolean;
};
export type RouteOptions = {
  replace?: boolean;
  preserveScroll?: boolean;
  bypassGuard?: boolean;
  resetScroll?: string[];
  scrollFrom?: string;
};
export const RouteContext = createContext<{
  route: RouteState;
  go: (next: RouteState, options?: RouteOptions) => boolean;
} | null>(null);

const identifier = (value: string | null) =>
  value && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : null;
const positive = (value: string | null, maximum = 100000) =>
  value && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= maximum
    ? Number(value)
    : 1;
function choice<T extends string>(
  value: string | null,
  choices: readonly T[],
  fallback: T,
): T {
  return choices.includes(value as T) ? (value as T) : fallback;
}

export function parseRoute(pathname: string, search: string): RouteState {
  const query = new URLSearchParams(search);
  const categoryPath = /^\/categories\/([A-Za-z0-9_-]{1,100})\/?$/.exec(
    pathname,
  );
  const paths: Record<string, View> = {
    "/": "overview",
    "/overview": "overview",
    "/bills": "bills",
    "/categories": "categories",
    "/update-history": "history",
  };
  const view = categoryPath
    ? "categories"
    : (paths[pathname.replace(/\/$/, "") || "/"] ?? "overview");
  const yearValue = query.get("year");
  const year =
    yearValue && /^[1-9]\d{3}$/.test(yearValue) ? yearValue : undefined;
  const monthValue = query.get("month");
  const month =
    !year && monthValue && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(monthValue)
      ? monthValue
      : undefined;
  const lastDay = month ? new Date(`${month}-01T00:00:00Z`) : null;
  if (lastDay) lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  const dayValue = query.get("day");
  const day =
    !year &&
    dayValue &&
    /^\d{1,2}$/.test(dayValue) &&
    Number(dayValue) >= 1 &&
    Number(dayValue) <= (lastDay?.getUTCDate() ?? 31)
      ? Number(dayValue)
      : null;
  const period = choice(
    query.get("period"),
    [
      "all",
      "01",
      "02",
      "03",
      "04",
      "05",
      "06",
      "07",
      "08",
      "09",
      "10",
      "11",
      "12",
    ],
    defaultFilters.period,
  );
  const requestedStatus = statusSchema.safeParse(query.get("status"));
  return {
    view,
    found:
      !!categoryPath ||
      pathname in paths ||
      pathname.replace(/\/$/, "") in paths,
    categoryId: categoryPath?.[1] ?? null,
    month,
    year,
    day,
    expanded: identifier(query.get("category")),
    child: identifier(query.get("subcategory")),
    billId: identifier(query.get("bill")),
    records: {
      page: positive(query.get("page")),
      sort: choice(query.get("sort"), ["amount", "date"], "amount"),
    },
    dailyRecords: {
      page: positive(query.get("dayPage")),
      sort: choice(query.get("daySort"), ["date", "amount"], "date"),
    },
    useMonthlyStatusDefault:
      view === "bills" && period !== "all" && !requestedStatus.success,
    filters: {
      status: requestedStatus.data ?? "all",
      period,
      provider: choice(
        query.get("provider"),
        ["all", "alipay", "wechat", "meituan", "icbc", "manual"],
        "all",
      ),
      kind: choice(
        query.get("kind"),
        [
          "all",
          "pending",
          "expense",
          "refund",
          "reimbursement",
          "debt_repayment",
          "investment",
        ],
        "all",
      ),
      category: choice(
        query.get("category"),
        ["all", "unclassified", "categorized"],
        "all",
      ),
      q: (query.get("q") ?? "").trim().slice(0, 200),
      page: positive(query.get("page")),
    },
  };
}

export function routeURL(route: RouteState): string {
  const query = new URLSearchParams();
  const put = (
    key: string,
    value: string | number | null | undefined,
    fallback?: string | number,
  ) => {
    if (
      value !== null &&
      value !== undefined &&
      value !== "" &&
      value !== fallback
    )
      query.set(key, String(value));
  };
  let path: string;
  if (route.view === "overview") {
    path = "/overview";
    put("year", route.year);
    if (!route.year) {
      put("month", route.month);
      put("day", route.day);
    }
    put("category", route.expanded);
    put("subcategory", route.expanded ? route.child : null);
    if (route.expanded) {
      put("sort", route.records.sort, "amount");
      put("page", route.records.page, 1);
    }
    if (route.day && !route.year) {
      put("daySort", route.dailyRecords.sort, "date");
      put("dayPage", route.dailyRecords.page, 1);
    }
  } else if (route.view === "bills") {
    path = "/bills";
    if (!route.useMonthlyStatusDefault)
      put(
        "status",
        route.filters.status,
        route.filters.period === "all" ? "all" : undefined,
      );
    for (const key of [
      "period",
      "provider",
      "kind",
      "category",
      "q",
      "page",
    ] as const)
      put(key, route.filters[key], defaultFilters[key]);
  } else if (route.view === "categories") {
    path =
      "/categories" +
      (route.categoryId ? "/" + encodeURIComponent(route.categoryId) : "");
    if (route.categoryId) {
      put("sort", route.records.sort, "amount");
      put("page", route.records.page, 1);
    }
  } else path = "/update-history";
  if (route.view !== "history") put("bill", route.billId);
  return path + (query.size ? "?" + query.toString() : "");
}

export function useOverviewNavigation() {
  const context = useContext(RouteContext);
  const [local, setLocal] = useState<OverviewNavigation>({
    month: undefined,
    year: undefined,
    day: null,
    expanded: null,
    child: null,
  });
  const state = context?.route ?? local;
  function change(patch: Partial<OverviewNavigation>, replace = false) {
    if (context)
      return context.go(
        {
          ...context.route,
          ...patch,
          billId: null,
          records:
            "expanded" in patch ||
            "child" in patch ||
            "month" in patch ||
            "year" in patch
              ? { page: 1, sort: "amount" }
              : context.route.records,
          dailyRecords:
            "day" in patch || "month" in patch || "year" in patch
              ? { page: 1, sort: "date" }
              : context.route.dailyRecords,
        },
        {
          replace,
          preserveScroll: true,
          resetScroll: ["day" in patch ? "overview-day" : "category-records"],
        },
      );
    setLocal((previous) => ({ ...previous, ...patch }));
    return true;
  }
  return { state, change };
}

export function useRecordNavigation(
  scope: "daily" | "category",
  defaultSort: "date" | "amount",
) {
  const context = useContext(RouteContext);
  const [local, setLocal] = useState<RecordNavigation>({
    page: 1,
    sort: defaultSort,
  });
  const key = scope === "daily" ? "dailyRecords" : "records";
  const state = context?.route[key] ?? local;
  function change(patch: Partial<RecordNavigation>, replace = false) {
    if (context)
      return context.go(
        { ...context.route, [key]: { ...state, ...patch }, billId: null },
        {
          replace,
          preserveScroll: true,
          resetScroll: [
            scope === "daily" ? "overview-day" : "category-records",
          ],
        },
      );
    setLocal((previous) => ({ ...previous, ...patch }));
    return true;
  }
  return { state, change };
}

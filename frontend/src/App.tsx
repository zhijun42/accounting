import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBlocker, useLocation, useNavigate } from "react-router";
import { api, errorMessage } from "./api";
import { count } from "./format";
import type {
  BillList as List,
  BillUpdate,
  Category,
  Detail,
  Filters,
  HistoryEntry,
  View,
} from "./models";
import { BillList } from "./components/BillList";
import { BillCategoryManager } from "./components/BillCategoryManager";
import { CategoryDialog } from "./components/CategoryDialog";
import { CategoryManager } from "./components/CategoryManager";
import { CategoryEditor } from "./components/CategoryEditor";
import { NavIcon } from "./components/NavIcon";
import { ReviewPanel } from "./components/ReviewPanel";
import { SpendingOverview } from "./components/SpendingOverview";
import { HistoryCards } from "./components/HistoryCards";
import { defaultFilters, parseRoute, routeURL, RouteContext } from "./routing";
import type { RouteOptions, RouteState } from "./routing";
import {
  rememberedSelection,
  saveScroll,
  useHistoryScroll,
} from "./historyScroll";

type SearchOrigin = {
  key: string;
  filters: Filters;
  selected: string | null;
  scrollTop: number;
};
const headings: Record<View, [string, string]> = {
  overview: ["消费概览", ""],
  bills: ["账单核对", "按支付日期浏览 · 跨平台记录可能重复，核对后再统计"],
  categories: ["分类管理", "自定义大类与小类"],
  history: ["修改记录", "查看修改前后、执行者与理由"],
};

export function App() {
  const location = useLocation();
  const routerNavigate = useNavigate();
  const route = useMemo(
    () => parseRoute(location.pathname, location.search),
    [location.pathname, location.search],
  );
  const routeRef = useRef(route);
  const locationRef = useRef(location);
  routeRef.current = route;
  locationRef.current = location;
  const [view, setView] = useState<View>(route.view);
  const [overviewRevision, setOverviewRevision] = useState(0);
  const [filters, setFilters] = useState(route.filters);
  const [list, setList] = useState<List | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyBefore, setHistoryBefore] = useState<number | null>(null);
  const [token, setToken] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState<{
    parent: string;
    assign: boolean;
  } | null>(null);
  const [editingOverviewCategory, setEditingOverviewCategory] =
    useState<Category | null>(null);
  const [managingBillCategories, setManagingBillCategories] = useState(false);
  const [migratedDetail, setMigratedDetail] = useState<{
    bill: Detail["bill"];
    editorKey: string;
  } | null>(null);
  const [assigned, setAssigned] = useState<string | null>(null);
  const [searchOrigin, setSearchOrigin] = useState<SearchOrigin | null>(null);
  const [scrollRestore, setScrollRestore] = useState<{ top: number } | null>(
    null,
  );
  const sequence = useRef(0);
  const detailSequence = useRef(0);
  const busy = useRef(false);
  const modified = useRef(false);
  const modalModified = useRef(false);
  const markModalDirty = useCallback((value: boolean) => {
    modalModified.current = value;
  }, []);
  const bypass = useRef(false);
  const appliedRoute = useRef<RouteState | null>(null);
  const bootPending = useRef(false);
  const [initialized, setInitialized] = useState(false);
  const [contentReady, setContentReady] = useState({ key: "", ready: false });
  const contentKey = `${route.view}:${route.month ?? ""}:${route.year ?? ""}:${route.categoryId ?? ""}`;
  const monthlyMonth = useRef(route.month);
  const rememberMonth = useCallback((month: string) => {
    monthlyMonth.current = month;
  }, []);
  if (route.view === "overview" && !route.year && route.month)
    monthlyMonth.current = route.month;
  const onContentReady = useCallback(
    (ready: boolean) => setContentReady({ key: contentKey, ready }),
    [contentKey],
  );
  const expectedDetail =
    route.billId ??
    (route.view === "bills" ? rememberedSelection(location.key) : null);
  useHistoryScroll(
    initialized &&
      !loading &&
      view === route.view &&
      JSON.stringify(filters) === JSON.stringify(route.filters) &&
      (!expectedDetail || detail?.bill.id === expectedDetail) &&
      (view === "bills" ||
        view === "history" ||
        (contentReady.key === contentKey && contentReady.ready)),
  );
  const markDirty = useCallback((value = true) => {
    modified.current = value;
    setDirty(value);
  }, []);
  const markClean = useCallback(() => {
    modified.current = false;
    modalModified.current = false;
    setDirty(false);
  }, []);
  const blocker = useBlocker(
    () =>
      !bypass.current &&
      (busy.current || modified.current || modalModified.current),
  );
  const handledBlock = useRef<string | null>(null);
  useEffect(() => {
    if (blocker.state !== "blocked") {
      handledBlock.current = null;
      return;
    }
    if (handledBlock.current === blocker.location.key) return;
    handledBlock.current = blocker.location.key;
    if (busy.current) {
      setNotice("正在保存，请稍后再返回。");
      blocker.reset();
    } else if (window.confirm("当前还有未保存的修改。放弃修改并继续吗？")) {
      markClean();
      blocker.proceed();
    } else blocker.reset();
  }, [blocker, markClean]);

  function go(next: RouteState, options: RouteOptions = {}): boolean {
    if (!options.bypassGuard && !discardAllowed()) return false;
    const current = locationRef.current;
    const url = routeURL(next);
    if (url === current.pathname + current.search) return true;
    saveScroll(current.key, detail?.bill.id ?? null);
    const onlyBill =
      routeURL({ ...next, billId: null }) ===
      routeURL({ ...routeRef.current, billId: null });
    const preserve = options.preserveScroll ?? onlyBill;
    const state = {
      ...(preserve ? { scrollFrom: options.scrollFrom ?? current.key } : {}),
      ...(options.resetScroll ? { resetScroll: options.resetScroll } : {}),
      ...(onlyBill && next.billId
        ? {
            billFrom: current.pathname + current.search,
            billFromKey: current.key,
          }
        : {}),
    };
    bypass.current = !!options.bypassGuard;
    routeRef.current = next;
    void Promise.resolve(
      routerNavigate(url, { replace: options.replace ?? false, state }),
    ).finally(() => {
      bypass.current = false;
    });
    return true;
  }
  function leaveBill() {
    const base = routeURL({ ...routeRef.current, billId: null });
    const origin = locationRef.current.state as {
      billFrom?: string;
      billFromKey?: string;
    } | null;
    if (origin?.billFrom === base && origin.billFromKey) {
      saveScroll(origin.billFromKey, null);
      bypass.current = true;
      void Promise.resolve(routerNavigate(-1)).finally(() => {
        bypass.current = false;
      });
    } else
      go(
        { ...routeRef.current, billId: null },
        { replace: true, preserveScroll: true, bypassGuard: true },
      );
  }

  const loadList = useCallback(
    async (
      next: Filters,
      prefer: string | null = null,
      preserved: Detail | null = null,
      chooseDetail = true,
      resetBillScroll = false,
    ) => {
      const requestedFilters = JSON.stringify(next);
      const request = ++sequence.current;
      ++detailSequence.current;
      const useMonthlyDefault =
        routeRef.current.view === "bills" &&
        routeRef.current.useMonthlyStatusDefault &&
        JSON.stringify(routeRef.current.filters) === requestedFilters;
      setLoading(true);
      setError("");
      if (!preserved) setDetail(null);
      try {
        const unfilteredMonth =
          useMonthlyDefault &&
          (next.provider !== "all" ||
            next.kind !== "all" ||
            next.category !== "all" ||
            next.q !== "");
        let result = await api.list(
          unfilteredMonth
            ? { ...defaultFilters, period: next.period, page: next.page }
            : next,
        );
        if (request !== sequence.current) return null;
        const hasPending = useMonthlyDefault && result.summary.pending > 0;
        if (hasPending) next = { ...next, status: "pending" };
        if (unfilteredMonth || hasPending) result = await api.list(next);
        if (request !== sequence.current) return null;
        const pages = Math.max(1, Math.ceil(result.total / result.page_size));
        const needsClamping = next.page > pages;
        if (needsClamping) {
          next = { ...next, page: pages };
          result = await api.list(next);
        }
        if (request !== sequence.current) return null;
        if (
          (useMonthlyDefault ||
            needsClamping ||
            (resetBillScroll && routeRef.current.billId)) &&
          routeRef.current.view === "bills" &&
          JSON.stringify(routeRef.current.filters) === requestedFilters
        ) {
          const resolved = {
            ...routeRef.current,
            filters: next,
            useMonthlyStatusDefault: false,
            ...(resetBillScroll ? { billId: null } : {}),
          };
          appliedRoute.current = resolved;
          bypass.current = true;
          void Promise.resolve(
            routerNavigate(routeURL(resolved), {
              replace: true,
              state: {
                ...locationRef.current.state,
                scrollFrom: locationRef.current.key,
                ...(resetBillScroll ? { resetScroll: ["bills"] } : {}),
              },
            }),
          ).finally(() => {
            bypass.current = false;
          });
        }
        setFilters(next);
        setList(result);
        if (resetBillScroll) setScrollRestore({ top: 0 });
        const id = chooseDetail
          ? prefer && routeRef.current.billId === prefer
            ? prefer
            : (result.items.find((item) => item.id === prefer)?.id ??
              result.items[0]?.id)
          : null;
        const selected = id
          ? preserved?.bill.id === id
            ? preserved
            : await api.detail(id)
          : null;
        if (request !== sequence.current) return null;
        setDetail(selected);
        setAssigned(null);
        markClean();
        return next;
      } catch (error) {
        if (request === sequence.current) {
          setError(errorMessage(error));
          setList(null);
        }
        return null;
      } finally {
        if (request === sequence.current) setLoading(false);
      }
    },
    [markClean, routerNavigate],
  );

  const boot = useCallback(async () => {
    bootPending.current = true;
    const request = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const [session, result] = await Promise.all([
        api.session(),
        api.categories(),
      ]);
      if (request !== sequence.current) return;
      setToken(session.csrf_token);
      setCategories(result.categories);
      const current = routeRef.current;
      appliedRoute.current = current;
      setView(current.view);
      setFilters(current.filters);
      await loadList(
        current.filters,
        current.billId,
        null,
        current.view === "bills",
      );
      if (current.billId && current.view !== "bills")
        await loadDetail(current.billId, true);
      if (current.view === "history") await loadHistory();
    } catch (error) {
      if (request === sequence.current) {
        setError(errorMessage(error));
        setLoading(false);
      }
    } finally {
      bootPending.current = false;
      setInitialized(true);
    }
  }, [loadList]);
  useEffect(() => {
    void boot();
    return () => {
      ++sequence.current;
      ++detailSequence.current;
    };
  }, [boot]);
  useEffect(() => {
    if (!route.found) return;
    const canonical = routeURL(route);
    if (location.pathname + location.search !== canonical) {
      bypass.current = true;
      void Promise.resolve(
        routerNavigate(canonical, {
          replace: true,
          state: { ...location.state, scrollFrom: location.key },
        }),
      ).finally(() => {
        bypass.current = false;
      });
    }
  }, [location, route, routerNavigate]);
  useEffect(() => {
    if (!initialized || !token || bootPending.current) return;
    const previous = appliedRoute.current;
    if (previous === route) return;
    appliedRoute.current = route;
    setDialog(null);
    setEditingOverviewCategory(null);
    setManagingBillCategories(false);
    const changedView = previous?.view !== route.view;
    const changedFilters =
      previous?.useMonthlyStatusDefault !== route.useMonthlyStatusDefault ||
      JSON.stringify(previous?.filters) !== JSON.stringify(route.filters);
    if (!changedView && !changedFilters && previous?.billId === route.billId)
      return;
    ++sequence.current;
    ++detailSequence.current;
    setView(route.view);
    setFilters(route.filters);
    setAssigned(null);
    setDialog(null);
    setError("");
    markClean();
    if (route.view === "bills" && (changedView || changedFilters)) {
      void loadList(
        route.filters,
        route.billId ?? rememberedSelection(location.key),
      );
    } else if (route.billId) {
      setLoading(false);
      void loadDetail(route.billId, true);
    } else {
      setOpen(false);
      setDetail(null);
      setLoading(false);
      const restored = rememberedSelection(location.key);
      if (route.view === "bills" && restored) void loadDetail(restored, true);
    }
    if (changedView && route.view === "history") void loadHistory();
  }, [location.key, route, initialized, token, loadList, markClean]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (modified.current || modalModified.current || busy.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function discardAllowed(): boolean {
    if (busy.current) return false;
    if (
      (modified.current || modalModified.current) &&
      !window.confirm("当前还有未保存的修改。放弃修改并继续吗？")
    )
      return false;
    markClean();
    return true;
  }
  async function loadDetail(id: string, force = false) {
    if (!force && !discardAllowed()) return;
    const request = ++detailSequence.current;
    setOpen(true);
    setAssigned(null);
    // A late detail response must not replace a draft entered on a newer selection.
    setDetail(null);
    try {
      const result = await api.detail(id);
      if (request === detailSequence.current) {
        setDetail(result);
        markClean();
      }
    } catch (error) {
      if (request === detailSequence.current) {
        setNotice(errorMessage(error));
        if (view !== "bills") setOpen(false);
      }
    }
  }
  function select(id: string) {
    go({ ...routeRef.current, billId: id });
  }
  function changeFilters(next: Filters) {
    setScrollRestore(null);
    const changedPeriod = next.period !== filters.period;
    go({
      ...routeRef.current,
      filters: changedPeriod ? { ...next, status: "all" } : next,
      useMonthlyStatusDefault: changedPeriod && next.period !== "all",
      billId: null,
    });
  }
  function search(query: string, scrollTop: number) {
    if (loading || !discardAllowed()) return;
    setScrollRestore(null);
    if (!searchOrigin && query !== filters.q) {
      setSearchOrigin({
        key: location.key,
        filters,
        selected: detail?.bill.id ?? null,
        scrollTop,
      });
    }
    const next = { ...filters, q: query, page: 1 };
    go({ ...routeRef.current, filters: next, billId: null });
  }
  async function returnFromSearch() {
    if (!searchOrigin || loading || !discardAllowed()) return;
    const origin = searchOrigin;
    const restored = await loadList(origin.filters, origin.selected);
    if (!restored) return;
    const next = {
      ...routeRef.current,
      filters: restored,
      billId: origin.selected,
    };
    appliedRoute.current = next;
    if (
      go(next, {
        preserveScroll: true,
        scrollFrom: origin.key,
        resetScroll: restored.page === origin.filters.page ? [] : ["bills"],
      })
    ) {
      setScrollRestore({
        top: restored.page === origin.filters.page ? origin.scrollTop : 0,
      });
      setSearchOrigin(null);
    }
  }
  async function navigate(next: View) {
    setScrollRestore(null);
    go({
      ...parseRoute(next === "history" ? "/update-history" : "/" + next, ""),
      filters: { ...filters, page: 1 },
    });
  }
  function changeOverviewPeriod(annual: boolean) {
    if (annual === !!route.year) return;
    go({
      ...route,
      year: annual
        ? (monthlyMonth.current?.slice(0, 4) ??
          String(new Date().getFullYear()))
        : undefined,
      month: annual ? undefined : monthlyMonth.current,
      day: null,
      expanded: null,
      child: null,
      billId: null,
      records: { page: 1, sort: "amount" },
      dailyPage: 1,
    });
  }
  async function loadHistory(before?: number, background = false) {
    const request = ++sequence.current;
    if (!background) setLoading(true);
    setError("");
    try {
      const result = await api.history(before);
      if (request === sequence.current) {
        const next = result.next_before;
        if (before !== undefined) {
          setHistory((previous) => [...previous, ...result.items]);
          setHistoryBefore(next);
        } else {
          setHistory(result.items);
          setHistoryBefore(next);
        }
      }
    } catch (error) {
      if (request === sequence.current) setError(errorMessage(error));
    } finally {
      if (request === sequence.current && !background) setLoading(false);
    }
  }
  async function confirmPage() {
    if (!list || !token || loading || busy.current) return;
    const eligible = list.items.filter((bill) => bill.bulk_confirmable).length;
    if (!eligible) return;
    if (modified.current || modalModified.current) {
      setNotice("请先保存或关闭正在编辑的账单，再确认本页。");
      return;
    }
    busy.current = true;
    setSaving(true);
    try {
      const result = await api.confirmPage(filters, list.items, token);
      setOpen(false);
      setAssigned(null);
      const refreshed = await loadList(filters, null, null, false, true);
      const skipped = result.skipped
        ? `，另有 ${result.skipped} 笔需逐笔核对`
        : "";
      setNotice(
        `已确认 ${result.confirmed} 笔${skipped}。${refreshed ? "" : "列表刷新失败，可点击刷新。"}`,
      );
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  async function save(payload: BillUpdate) {
    if (!detail || busy.current) return;
    const id = detail.bill.id;
    const index = list?.items.findIndex((item) => item.id === id) ?? -1;
    const next = payload.confirm
      ? (list?.items[index + 1]?.id ?? list?.items[index - 1]?.id ?? null)
      : id;
    busy.current = true;
    setSaving(true);
    try {
      const result = await api.update(id, payload, token);
      markClean();
      if (view !== "bills") {
        ++detailSequence.current;
        setOpen(false);
        setDetail(null);
        setAssigned(null);
        setOverviewRevision((value) => value + 1);
        if (view === "history") {
          await loadHistory(undefined, true);
        }
        leaveBill();
        // A successful save must stay successful if refreshing sidebar counts fails.
        try {
          setList(await api.list(filters));
        } catch {
          setNotice("修改已保存，侧栏计数刷新失败；可稍后刷新。");
          return;
        }
      } else {
        setDetail(result);
        await loadList(filters, next, payload.confirm ? null : result);
        if (routeRef.current.billId) {
          const chosen = payload.confirm
            ? next
            : result.bill.kind === "income" ||
                result.bill.kind === "internal_transfer"
              ? null
              : id;
          appliedRoute.current = { ...routeRef.current, billId: chosen };
          go(appliedRoute.current, {
            replace: true,
            preserveScroll: true,
            bypassGuard: true,
          });
        }
      }
      setNotice(
        payload.confirm && view === "bills"
          ? "已确认，人工分类已保护。继续下一笔。"
          : "修改已保存，并记入本地审计历史。",
      );
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  const summary = list?.summary;
  const [title, subtitle] = headings[view];
  function editOverviewCategory(id: string) {
    const category = categories.find((item) => item.id === id);
    if (category && discardAllowed()) setEditingOverviewCategory(category);
  }

  function finishOverviewCategoryEdit(updated: Category[], message: string) {
    setEditingOverviewCategory(null);
    setCategories(updated);
    setOverviewRevision((value) => value + 1);
    setNotice(message);
    const current = routeRef.current;
    const expanded = updated.some((item) => item.id === current.expanded)
      ? current.expanded
      : null;
    const child =
      expanded &&
      updated.some(
        (item) => item.id === current.child && item.parent_id === expanded,
      )
        ? current.child
        : null;
    if (expanded !== current.expanded || child !== current.child)
      go(
        {
          ...current,
          expanded,
          child,
          records: { page: 1, sort: current.records.sort },
        },
        {
          replace: true,
          preserveScroll: true,
          resetScroll: ["category-records"],
          bypassGuard: true,
        },
      );
  }

  function closeDetail() {
    if (!discardAllowed()) return false;
    leaveBill();
    setOpen(false);
    setDetail(null);
    setAssigned(null);
    ++detailSequence.current;
    return true;
  }
  const editorKey =
    detail &&
    (migratedDetail?.bill === detail.bill
      ? migratedDetail.editorKey
      : `${detail.bill.id}:${detail.bill.revision}`);

  async function finishBillCategoryEdit(
    updated: Category[],
    message: string,
    replacement?: string,
  ) {
    setCategories(updated);
    setOverviewRevision((value) => value + 1);
    setNotice(message);
    if (
      !replacement ||
      !detail ||
      !editorKey ||
      !detail.bill.category_id ||
      updated.some((category) => category.id === detail.bill.category_id)
    )
      return;
    const expected = {
      ...detail.bill,
      revision: detail.bill.revision + 1,
      category_id: replacement,
    };
    try {
      const latest = await api.detail(detail.bill.id);
      if (
        Object.keys(expected).every((field) => {
          const key = field as keyof typeof expected;
          return latest.bill[key] === expected[key];
        })
      ) {
        setMigratedDetail({ bill: latest.bill, editorKey });
        setDetail(latest);
      } else {
        setNotice(
          "分类已删除，但账单还有其他修改。草稿已保留，请重新核对该笔账单。",
        );
      }
    } catch {
      setNotice("分类已删除，账单详情暂未更新。草稿已保留。");
    }
  }

  const reviewPanel = detail && (
    <ReviewPanel
      key={editorKey}
      detail={detail}
      categories={categories}
      open={open}
      saving={saving}
      dirty={dirty}
      assigned={assigned}
      onDirty={markDirty}
      onSave={save}
      confirmLabel={view === "bills" ? "确认并下一笔" : "保存并确认"}
      onReload={() => void loadDetail(detail.bill.id)}
      onClose={closeDetail}
      onAddCategory={(parent) => setDialog({ parent, assign: true })}
      onManageCategories={() => setManagingBillCategories(true)}
    />
  );
  if (!route.found)
    return (
      <main className="workspace">
        <h1>页面不存在</h1>
        <a href="/overview">返回消费概览</a>
      </main>
    );
  return (
    <RouteContext.Provider value={{ route, go }}>
      {open && (
        <button
          type="button"
          className={`review-backdrop${view === "bills" ? " bills-review-backdrop" : ""}`}
          aria-label="关闭账单弹窗"
          tabIndex={-1}
          disabled={saving || !!dialog || managingBillCategories}
          onClick={closeDetail}
        />
      )}
      <aside className="sidebar">
        <a
          className="brand"
          href="/"
          aria-label="生活账本首页"
          onClick={(event) => {
            event.preventDefault();
            void navigate("overview");
          }}
        >
          <span className="brand-mark">账</span>
        </a>
        <div className="nav-label">我的账本</div>
        <nav aria-label="主导航">
          <button
            className={`nav-item${view === "overview" ? " active" : ""}`}
            aria-label="消费概览"
            aria-current={view === "overview" ? "page" : undefined}
            disabled={saving}
            onClick={() => void navigate("overview")}
          >
            <NavIcon name="overview" />
            <span className="nav-text">消费概览</span>
          </button>
          <button
            className={`nav-item${view === "bills" ? " active" : ""}`}
            aria-label="账单核对"
            aria-current={view === "bills" ? "page" : undefined}
            disabled={saving}
            onClick={() => void navigate("bills")}
          >
            <NavIcon name="bills" />
            <span className="nav-text">账单核对</span>
            <small>{summary ? count(summary.total) : "—"}</small>
          </button>
          <div className="nav-divider" />
          <button
            className={`nav-item${view === "history" ? " active" : ""}`}
            aria-label="修改记录"
            aria-current={view === "history" ? "page" : undefined}
            disabled={saving}
            onClick={() => void navigate("history")}
          >
            <NavIcon name="history" />
            <span className="nav-text">修改记录</span>
          </button>
        </nav>
      </aside>
      <main
        data-scroll-key="workspace"
        className={`workspace${view === "bills" ? " workspace-bills" : view === "overview" ? " workspace-overview" : ""}`}
      >
        <header className="page-header">
          <div>
            <h1>{title}</h1>
            {view === "overview" ? (
              <div
                className="spending-period-tabs"
                role="group"
                aria-label="消费周期"
              >
                <button
                  disabled={saving}
                  aria-pressed={!route.year}
                  onClick={() => changeOverviewPeriod(false)}
                >
                  月度消费
                </button>
                <button
                  disabled={saving}
                  aria-pressed={!!route.year}
                  onClick={() => changeOverviewPeriod(true)}
                >
                  年度消费
                </button>
              </div>
            ) : (
              <p>{subtitle}</p>
            )}
          </div>
        </header>
        {view === "overview" &&
          (token ? (
            <>
              <SpendingOverview
                token={token}
                onFilterDirty={markModalDirty}
                onFilterBusy={(value) => {
                  busy.current = value;
                  setSaving(value);
                }}
                revision={overviewRevision}
                saving={saving}
                selected={open ? (detail?.bill.id ?? null) : null}
                onSelect={(id) => void select(id)}
                onEditCategory={editOverviewCategory}
                onBeforeMonthChange={discardAllowed}
                onMonthLoaded={rememberMonth}
                onReady={onContentReady}
              />
            </>
          ) : (
            <div className="spending-empty" role={error ? "alert" : "status"}>
              {error || "正在连接本地账本…"}
              {error && (
                <button
                  className="secondary-button"
                  onClick={() => void boot()}
                >
                  重试
                </button>
              )}
            </div>
          ))}
        {view === "bills" && (
          <section id="bills-view">
            <div className="review-layout">
              <BillList
                list={list}
                filters={filters}
                selected={detail?.bill.id ?? null}
                loading={loading}
                saving={saving}
                error={error}
                onFilter={changeFilters}
                onSearch={search}
                onReturn={
                  searchOrigin ? () => void returnFromSearch() : undefined
                }
                scrollRestore={scrollRestore}
                onSelect={(id) => void select(id)}
                onConfirmPage={() => void confirmPage()}
                onRefresh={() => {
                  if (discardAllowed()) {
                    if (token) void loadList(filters, detail?.bill.id ?? null);
                    else void boot();
                  }
                }}
              />
              {reviewPanel || (
                <aside className="detail-panel" aria-label="逐笔核对">
                  <div className="detail-empty">
                    <div className="empty-symbol">▤</div>
                    <p>
                      {loading ? (
                        "正在读取记录…"
                      ) : (
                        <>
                          选择左侧记录，查看原始来源，
                          <br />
                          补充分类与真实的使用日期。
                        </>
                      )}
                    </p>
                  </div>
                </aside>
              )}
            </div>
          </section>
        )}
        {view === "categories" && (
          <CategoryManager
            categories={categories}
            token={token}
            revision={overviewRevision}
            saving={saving}
            selectedBill={open ? (detail?.bill.id ?? null) : null}
            onSelectBill={(id) => void select(id)}
            onBeforeChange={discardAllowed}
            onDialogDirty={markModalDirty}
            onReady={onContentReady}
            onBusy={(value) => {
              busy.current = value;
              setSaving(value);
            }}
            onChanged={(updated, message) => {
              setCategories(updated);
              setNotice(message);
              setOverviewRevision((value) => value + 1);
            }}
            onAdd={(parent) => setDialog({ parent, assign: false })}
          />
        )}
        {view !== "bills" && open && (
          <div className="overview-review-panel">
            {reviewPanel || (
              <aside className="detail-panel" aria-label="逐笔核对">
                <div className="detail-heading">
                  <h2>正在读取消费…</h2>
                  <button aria-label="关闭核对面板" onClick={closeDetail}>
                    ×
                  </button>
                </div>
              </aside>
            )}
          </div>
        )}
        {view === "history" && (
          <section id="history-view">
            <div className="view-toolbar">
              <div>
                <h2>最近的修改</h2>
              </div>
              <button
                className="quiet-button"
                disabled={loading || saving}
                onClick={() => {
                  if (discardAllowed()) void loadHistory();
                }}
              >
                ↻ 刷新
              </button>
            </div>
            <div className="history-container" aria-busy={loading}>
              {error && <p role="alert">{error}</p>}
              {loading && !history.length ? (
                <p>正在读取…</p>
              ) : (
                (!error || history.length > 0) && (
                  <HistoryCards
                    items={history}
                    disabled={loading || saving}
                    onOpen={select}
                  />
                )
              )}
              {historyBefore !== null && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={loading || saving}
                  onClick={() => void loadHistory(historyBefore)}
                >
                  {loading ? "正在读取…" : "加载更早记录"}
                </button>
              )}
            </div>
          </section>
        )}
      </main>
      {managingBillCategories && (
        <BillCategoryManager
          token={token}
          onClose={() => setManagingBillCategories(false)}
          onChanged={finishBillCategoryEdit}
          onBusy={(value) => {
            busy.current = value;
            setSaving(value);
          }}
          onDirty={markModalDirty}
        />
      )}
      {editingOverviewCategory && (
        <CategoryEditor
          key={editingOverviewCategory.id}
          category={editingOverviewCategory}
          categories={categories}
          token={token}
          onClose={() => setEditingOverviewCategory(null)}
          onChanged={finishOverviewCategoryEdit}
          onBusy={(value) => {
            busy.current = value;
            setSaving(value);
          }}
          onDirty={markModalDirty}
        />
      )}
      {dialog && (
        <CategoryDialog
          categories={categories}
          parent={dialog.parent}
          token={token}
          onDirty={markModalDirty}
          onBusy={(value) => {
            busy.current = value;
          }}
          onClose={() => setDialog(null)}
          onCreated={(id, updated) => {
            setCategories(updated);
            if (dialog.assign) {
              setAssigned(id);
              markDirty();
            }
            setDialog(null);
            setNotice("新分类已添加。");
          }}
        />
      )}
      {notice && (
        <div className="toast" role="status" aria-live="polite">
          {notice}
        </div>
      )}
    </RouteContext.Provider>
  );
}

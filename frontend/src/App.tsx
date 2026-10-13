import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "./api";
import { count } from "./format";
import type {
  Audit,
  BillList as List,
  BillUpdate,
  Category,
  Detail,
  Filters,
  Status,
  View,
} from "./models";
import { BillList, statuses } from "./components/BillList";
import { CategoryDialog } from "./components/CategoryDialog";
import { CategoryManager } from "./components/CategoryManager";
import { ReviewPanel } from "./components/ReviewPanel";
import { SpendingOverview } from "./components/SpendingOverview";
import { History } from "./components/shared";

const initialFilters: Filters = {
  status: "all",
  period: "scope",
  provider: "all",
  kind: "all",
  category: "all",
  q: "",
  page: 1,
};
type SearchOrigin = {
  filters: Filters;
  selected: string | null;
  scrollTop: number;
};
const headings: Record<View, [string, string]> = {
  overview: ["消费概览", "按使用日期，认识每个月的生活"],
  bills: ["账单核对", "按支付日期浏览 · 跨平台记录可能重复，核对后再统计"],
  categories: ["分类管理", "自定义大类与小类"],
  history: ["修改记录", "查看修改前后、执行者与理由"],
};

export function App({ initialView = "overview" }: { initialView?: View }) {
  const [view, setView] = useState<View>(initialView);
  const [overviewRevision, setOverviewRevision] = useState(0);
  const [filters, setFilters] = useState(initialFilters);
  const [list, setList] = useState<List | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [history, setHistory] = useState<Audit[]>([]);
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
  const [assigned, setAssigned] = useState<string | null>(null);
  const [searchOrigin, setSearchOrigin] = useState<SearchOrigin | null>(null);
  const [scrollRestore, setScrollRestore] = useState<{ top: number } | null>(
    null,
  );
  const sequence = useRef(0);
  const detailSequence = useRef(0);
  const busy = useRef(false);
  const modified = useRef(false);
  const markDirty = useCallback(() => {
    modified.current = true;
    setDirty(true);
  }, []);
  const markClean = useCallback(() => {
    modified.current = false;
    setDirty(false);
  }, []);

  const loadList = useCallback(
    async (
      next: Filters,
      prefer: string | null = null,
      preserved: Detail | null = null,
      chooseDetail = true,
    ) => {
      const request = ++sequence.current;
      ++detailSequence.current;
      setLoading(true);
      setError("");
      if (!preserved) setDetail(null);
      try {
        let result = await api.list(next);
        const pages = Math.max(1, Math.ceil(result.total / result.page_size));
        if (next.page > pages) {
          next = { ...next, page: pages };
          result = await api.list(next);
        }
        if (request !== sequence.current) return null;
        setFilters(next);
        setList(result);
        const id = chooseDetail
          ? (result.items.find((item) => item.id === prefer)?.id ??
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
    [markClean],
  );

  const boot = useCallback(async () => {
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
      await loadList(initialFilters, null, null, initialView === "bills");
    } catch (error) {
      if (request === sequence.current) {
        setError(errorMessage(error));
        setLoading(false);
      }
    }
  }, [loadList, initialView]);
  useEffect(() => {
    void boot();
    return () => {
      ++sequence.current;
      ++detailSequence.current;
    };
  }, [boot]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (modified.current || busy.current) {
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
      modified.current &&
      !window.confirm("这笔记录还有未保存的修改。放弃修改并继续吗？")
    )
      return false;
    markClean();
    return true;
  }
  async function select(id: string, force = false) {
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
  function changeFilters(next: Filters) {
    if (!discardAllowed()) return;
    setScrollRestore(null);
    setFilters(next);
    void loadList(next, detail?.bill.id ?? null);
  }
  function search(query: string, scrollTop: number) {
    if (loading || !discardAllowed()) return;
    setScrollRestore(null);
    if (!searchOrigin && query !== filters.q) {
      setSearchOrigin({
        filters,
        selected: detail?.bill.id ?? null,
        scrollTop,
      });
    }
    const next = { ...filters, q: query, page: 1 };
    setFilters(next);
    void loadList(next, detail?.bill.id ?? null);
  }
  async function returnFromSearch() {
    if (!searchOrigin || loading || !discardAllowed()) return;
    const origin = searchOrigin;
    const restored = await loadList(origin.filters, origin.selected);
    if (restored) {
      setScrollRestore({
        top: restored.page === origin.filters.page ? origin.scrollTop : 0,
      });
      setSearchOrigin(null);
    }
  }
  async function navigate(next: View, status: Status = filters.status) {
    if (!discardAllowed()) return;
    setScrollRestore(null);
    ++sequence.current;
    ++detailSequence.current;
    setView(next);
    setOpen(false);
    setError("");
    setAssigned(null);
    if (next === "overview" || next === "categories") {
      setDetail(null);
      setLoading(false);
      setOverviewRevision((value) => value + 1);
    }
    if (next === "bills") {
      const updated = { ...filters, status, page: 1 };
      setFilters(updated);
      await loadList(updated, detail?.bill.id ?? null);
    } else if (next === "history") {
      const request = sequence.current;
      setLoading(true);
      try {
        const result = await api.history();
        if (request === sequence.current) setHistory(result.items);
      } catch (error) {
        if (request === sequence.current) setError(errorMessage(error));
      } finally {
        if (request === sequence.current) setLoading(false);
      }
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
  function closeDetail() {
    if (!discardAllowed()) return false;
    setOpen(false);
    setDetail(null);
    setAssigned(null);
    ++detailSequence.current;
    return true;
  }
  const reviewPanel = detail && (
    <ReviewPanel
      key={`${detail.bill.id}:${detail.bill.revision}`}
      detail={detail}
      categories={categories}
      open={open}
      saving={saving}
      dirty={dirty}
      assigned={assigned}
      onDirty={markDirty}
      onSave={save}
      confirmLabel={view === "bills" ? "确认并下一笔" : "保存并确认"}
      onReload={() => {
        if (discardAllowed()) void select(detail.bill.id, true);
      }}
      onClose={closeDetail}
      onAddCategory={(parent) => setDialog({ parent, assign: true })}
    />
  );
  return (
    <>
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
            disabled={saving}
            onClick={() => void navigate("overview")}
          >
            <span>◴</span>消费概览
          </button>
          {(
            [
              "all",
              "ai_reviewed_pending",
              "ai_unreviewed_pending",
              "confirmed",
            ] as const
          ).map((status, index) => (
            <button
              key={status}
              className={`nav-item${view === "bills" && filters.status === status ? " active" : ""}`}
              aria-label={statuses[status]}
              disabled={saving}
              onClick={() => void navigate("bills", status)}
            >
              <span>{["▤", "◉", "◷", "✓"][index]}</span>
              <div className="nav-text">
                {status === "ai_reviewed_pending" ? (
                  <>
                    AI已检查
                    <br />
                    待核对
                  </>
                ) : status === "ai_unreviewed_pending" ? (
                  <>
                    AI未检查
                    <br />
                    待核对
                  </>
                ) : (
                  statuses[status]
                )}
              </div>
              <small>
                {summary
                  ? count(summary[status === "all" ? "total" : status])
                  : "—"}
              </small>
            </button>
          ))}
          <div className="nav-divider" />
          <button
            className={`nav-item${view === "categories" ? " active" : ""}`}
            disabled={saving}
            onClick={() => void navigate("categories")}
          >
            <span>▦</span>分类管理
          </button>
          <button
            className={`nav-item${view === "history" ? " active" : ""}`}
            disabled={saving}
            onClick={() => void navigate("history")}
          >
            <span>↶</span>修改记录
          </button>
        </nav>
      </aside>
      <main
        className={`workspace${view === "bills" ? " workspace-bills" : view === "overview" ? " workspace-overview" : ""}`}
      >
        <header className="page-header">
          <div>
            <h1>{title}</h1>
            <p>{subtitle}</p>
          </div>
        </header>
        {view === "overview" &&
          (token ? (
            <>
              <SpendingOverview
                revision={overviewRevision}
                saving={saving}
                selected={open ? (detail?.bill.id ?? null) : null}
                onSelect={(id) => void select(id)}
                onBeforeMonthChange={closeDetail}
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
                    <h2>每一笔，都值得被理解</h2>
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
            onBeforeChange={closeDetail}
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
        {(view === "overview" || view === "categories") && open && (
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
                <p>
                  显示最近 100 条人工或 AI 修改；导入记录可在每笔账单中查看。
                </p>
              </div>
              <button
                className="quiet-button"
                onClick={() => void navigate("history")}
              >
                ↻ 刷新
              </button>
            </div>
            <div className="history-container">
              {loading ? (
                "正在读取…"
              ) : error ? (
                <p role="alert">{error}</p>
              ) : (
                <History items={history} descriptions />
              )}
            </div>
          </section>
        )}
      </main>
      {dialog && (
        <CategoryDialog
          categories={categories}
          parent={dialog.parent}
          token={token}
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
    </>
  );
}

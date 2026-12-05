import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  count,
  dateText,
  kinds,
  money,
  providers,
  reviewLabel,
} from "../format";
import type { BillList as List, Filters } from "../models";
import { categoryFilterSchema, statusSchema } from "../models";
import { Options, SourcePill } from "./shared";

const statuses = {
  all: "全部记录",
  pending: "未核对",
  ai_reviewed_pending: "AI已检查待核对",
  ai_unreviewed_pending: "AI未检查待核对",
  confirmed: "已确认",
};
type Props = {
  list: List | null;
  filters: Filters;
  selected: string | null;
  loading: boolean;
  saving: boolean;
  error: string;
  onFilter: (filters: Filters) => void;
  onSearch: (query: string, scrollTop: number) => void;
  onReturn?: (() => void) | undefined;
  scrollRestore?: { top: number } | null;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  onConfirmPage: () => void;
};

export function BillList({
  list,
  filters,
  selected,
  loading,
  saving,
  error,
  onFilter,
  onSearch,
  onReturn,
  scrollRestore,
  onSelect,
  onRefresh,
  onConfirmPage,
}: Props) {
  const [search, setSearch] = useState(filters.q);
  const [pageInput, setPageInput] = useState(String(filters.page));
  const pages = list ? Math.max(1, Math.ceil(list.total / list.page_size)) : 1;
  const confirmable =
    list?.items.filter((bill) => bill.bulk_confirmable).length ?? 0;
  const pending =
    list?.items.filter((bill) => bill.review_status === "pending").length ?? 0;
  const scroller = useRef<HTMLDivElement>(null);
  const scrollPosition = useRef(0);
  const filterKey = JSON.stringify(filters);
  useLayoutEffect(() => {
    scrollPosition.current = 0;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [filterKey]);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scrollPosition.current;
  }, [list]);
  useLayoutEffect(() => {
    if (!scrollRestore) return;
    scrollPosition.current = scrollRestore.top;
    if (scroller.current) scroller.current.scrollTop = scrollRestore.top;
  }, [scrollRestore]);
  useEffect(() => {
    setSearch(filters.q);
  }, [filters.q]);
  useEffect(() => {
    setPageInput(String(filters.page));
  }, [filterKey, filters.page, pages]);
  return (
    <section
      className="records-panel"
      aria-label="账单列表"
      aria-busy={loading}
    >
      <div className="records-heading">
        <div>
          <h2>{statuses[filters.status]}</h2>
          <span>
            {loading
              ? "正在读取本地数据库…"
              : list
                ? `${count(list.total)} 条记录`
                : "未能加载"}
          </span>
        </div>
        <div>
          {onReturn && (
            <button
              className="quiet-button"
              disabled={loading || saving}
              onClick={onReturn}
            >
              ← 返回搜索前
            </button>
          )}
          <button
            className="quiet-button"
            disabled={saving}
            onClick={onRefresh}
          >
            ↻ 刷新
          </button>
        </div>
      </div>
      <div className="toolbar">
        <form
          className="search-field"
          onSubmit={(event) => {
            event.preventDefault();
            if (!loading && !saving)
              onSearch(search.trim(), scrollPosition.current);
          }}
        >
          <span aria-hidden="true">⌕</span>
          <input
            aria-label="搜索商户、商品或交易号"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索商户、商品或交易号"
            maxLength={200}
            disabled={saving}
          />
          <button type="submit" aria-label="搜索" disabled={loading || saving}>
            ↵
          </button>
        </form>
        <select
          aria-label="支付日期范围"
          value={filters.period}
          disabled={saving}
          onChange={(event) =>
            onFilter({ ...filters, period: event.target.value, page: 1 })
          }
        >
          <option value="all">2026 年全部日期</option>
          {Array.from({ length: 12 }, (_, index) => (
            <option key={index} value={String(index + 1).padStart(2, "0")}>
              {index + 1} 月
            </option>
          ))}
        </select>
        <select
          aria-label="核对状态筛选"
          value={filters.status}
          disabled={saving}
          onChange={(event) =>
            onFilter({
              ...filters,
              status: statusSchema.parse(event.target.value),
              page: 1,
            })
          }
        >
          {statusSchema.options.map((status) => (
            <option key={status} value={status}>
              {status === "all" ? "全部核对状态" : statuses[status]}
            </option>
          ))}
        </select>
        <select
          aria-label="来源平台"
          value={filters.provider}
          disabled={saving}
          onChange={(event) =>
            onFilter({ ...filters, provider: event.target.value, page: 1 })
          }
        >
          <option value="all">全部来源</option>
          <Options labels={providers} />
        </select>
        <select
          aria-label="资金性质筛选"
          value={filters.kind}
          disabled={saving}
          onChange={(event) =>
            onFilter({ ...filters, kind: event.target.value, page: 1 })
          }
        >
          <option value="all">全部性质</option>
          <Options
            labels={Object.fromEntries(
              Object.entries(kinds).filter(
                ([kind]) => kind !== "income" && kind !== "internal_transfer",
              ),
            )}
          />
        </select>
        <select
          aria-label="分类筛选"
          value={filters.category}
          disabled={saving}
          onChange={(event) =>
            onFilter({
              ...filters,
              category: categoryFilterSchema.parse(event.target.value),
              page: 1,
            })
          }
        >
          <option value="all">全部分类状态</option>
          <option value="unclassified">待分类</option>
          <option value="categorized">已分类</option>
        </select>
      </div>
      <div
        ref={scroller}
        data-scroll-key="bills"
        className="table-scroll"
        role="region"
        aria-label="滚动账单记录"
        tabIndex={0}
        onScroll={(event) => {
          scrollPosition.current = event.currentTarget.scrollTop;
        }}
      >
        <table>
          <thead>
            <tr>
              <th>交易内容 / 日期</th>
              <th>来源</th>
              <th>分类 / 状态</th>
              <th className="amount-cell">金额</th>
            </tr>
          </thead>
          <tbody>
            {error || !list?.items.length ? (
              <tr>
                <td colSpan={4} className="empty-state">
                  {loading ? (
                    "正在读取记录…"
                  ) : error ? (
                    <span role="alert">
                      {error}
                      <br />
                      检查服务后点击“刷新”重试。
                    </span>
                  ) : (
                    <>
                      这里暂时没有记录。
                      <br />
                      试试调整日期、来源或搜索条件。
                    </>
                  )}
                </td>
              </tr>
            ) : (
              list.items.map((bill) => {
                const category = bill.category_name
                  ? [bill.parent_category_name, bill.category_name]
                      .filter(Boolean)
                      .join(" / ")
                  : bill.kind === "pending" || bill.kind === "expense"
                    ? "待分类"
                    : kinds[bill.kind];
                const description =
                  bill.description || bill.counterparty || "来源记录";
                return (
                  <tr
                    key={bill.id}
                    className={`bill-row${bill.id === selected ? " selected" : ""}`}
                    tabIndex={saving || loading ? -1 : 0}
                    aria-selected={bill.id === selected}
                    aria-label={`${description}，${money(bill.amount_cents)}`}
                    onClick={() => {
                      if (!saving && !loading) onSelect(bill.id);
                    }}
                    onKeyDown={(event) => {
                      if (
                        !saving &&
                        !loading &&
                        ["Enter", " "].includes(event.key)
                      ) {
                        event.preventDefault();
                        onSelect(bill.id);
                      }
                    }}
                  >
                    <td>
                      <div className="bill-description" title={description}>
                        {description}
                      </div>
                      <div
                        className="bill-meta"
                        title={bill.counterparty || "商铺未提供"}
                      >
                        {dateText(bill.paid_at)} ·{" "}
                        {bill.counterparty || "商铺未提供"}
                      </div>
                    </td>
                    <td>
                      <SourcePill provider={bill.source_provider} />
                    </td>
                    <td>
                      <span
                        className={`category-text${bill.category_id ? "" : " unset"}`}
                      >
                        {category}
                      </span>
                      <span
                        className={`status-dot${bill.review_status !== "pending" ? " confirmed" : bill.ai_reviewed ? " ai-reviewed" : ""}`}
                      >
                        {reviewLabel(bill)}
                      </span>
                      {bill.review_status === "pending" &&
                        !bill.bulk_confirmable && (
                          <small className="amount-note">需逐笔核对</small>
                        )}
                    </td>
                    <td
                      className={`amount-cell${bill.direction === "inflow" ? " inflow" : ""}`}
                    >
                      {bill.direction === "outflow"
                        ? "−"
                        : bill.direction === "inflow"
                          ? "+"
                          : ""}
                      {money(bill.amount_cents)}
                      {bill.inclusion_status === "excluded" && (
                        <small className="amount-note">已排除</small>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <footer className="pagination">
        <div className="bill-page-actions">
          <span>
            {list?.total
              ? `第 ${(list.page - 1) * list.page_size + 1}—${Math.min(list.page * list.page_size, list.total)} 条 · 共 ${count(list.total)} 条`
              : "没有匹配的记录"}
          </span>
          {pending > 0 && !error && (
            <>
              <button
                type="button"
                className="primary-button"
                disabled={loading || saving || confirmable === 0}
                onClick={onConfirmPage}
              >
                确认本页（{confirmable} 笔）
              </button>
              {pending > confirmable && (
                <span>{pending - confirmable} 笔需逐笔核对</span>
              )}
            </>
          )}
        </div>
        <div>
          <button
            className="icon-button"
            disabled={loading || saving || filters.page <= 1}
            aria-label="上一页"
            onClick={() => onFilter({ ...filters, page: filters.page - 1 })}
          >
            ‹
          </button>
          <form
            className="page-jump"
            aria-label="页码跳转"
            onSubmit={(event) => {
              event.preventDefault();
              const page = Number(pageInput);
              if (
                loading ||
                saving ||
                !list?.total ||
                !Number.isSafeInteger(page) ||
                page < 1 ||
                page > pages
              )
                return;
              setPageInput(String(filters.page));
              if (page !== filters.page) onFilter({ ...filters, page });
            }}
          >
            <input
              type="number"
              inputMode="numeric"
              aria-label="跳转页码"
              title={`输入 1—${pages} 的整数页码，按 Enter 跳转`}
              min={1}
              max={pages}
              step={1}
              required
              value={pageInput}
              disabled={loading || saving || pages <= 1}
              onChange={(event) => setPageInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <span>/ {pages}</span>
          </form>
          <button
            className="icon-button"
            disabled={loading || saving || filters.page >= pages}
            aria-label="下一页"
            onClick={() => onFilter({ ...filters, page: filters.page + 1 })}
          >
            ›
          </button>
        </div>
      </footer>
    </section>
  );
}

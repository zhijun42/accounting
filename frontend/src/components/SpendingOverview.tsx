import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { count, money } from "../format";
import type { AnnualSpending, Spending, SpendingRecord } from "../models";
import { SourcePill } from "./shared";
import { MonthlySpendingFilter } from "./MonthlySpendingFilter";
import { useOverviewNavigation, useRecordNavigation } from "../routing";

const colors = [
  "#2378ee",
  "#57a0f5",
  "#82baf7",
  "#6697b8",
  "#7b88c9",
  "#9da9d6",
  "#71b9b2",
  "#a1cbbf",
  "#c0b090",
  "#d4c9b5",
];
const percent = (amount: number, total: number) =>
  total ? `${((amount / total) * 100).toFixed(1)}%` : "0%";

function shiftedMonth(month: string, offset: number): string {
  const [year, number] = month.split("-").map(Number);
  const value = new Date(Date.UTC(year!, number! - 1 + offset, 1));
  return value.toISOString().slice(0, 7);
}

export function SpendingRecords({
  records,
  onSelect,
  disabled,
  selected,
  emptyMessage = "这一天没有已确认的消费。",
  scope = "category",
}: {
  records: SpendingRecord[];
  onSelect: (id: string) => void;
  disabled: boolean;
  selected: string | null;
  emptyMessage?: string;
  scope?: "daily" | "category";
}) {
  const {
    state: { page, sort },
    change,
  } = useRecordNavigation(scope);
  const [input, setInput] = useState(String(page));
  const setPage = (value: number) => change({ page: value });
  const scroller = useRef<HTMLDivElement>(null);
  const pages = Math.max(1, Math.ceil(records.length / 50));
  const currentPage = Math.min(page, pages);
  const sorted = [...records].sort((a, b) =>
    sort === "amount"
      ? b.personal_net_cents - a.personal_net_cents ||
        b.effective_usage_date.localeCompare(a.effective_usage_date) ||
        a.id.localeCompare(b.id)
      : b.effective_usage_date.localeCompare(a.effective_usage_date) ||
        b.paid_at.localeCompare(a.paid_at) ||
        a.id.localeCompare(b.id),
  );
  useEffect(() => {
    if (page !== currentPage) change({ page: currentPage }, true);
    setInput(String(currentPage));
  }, [currentPage, page]);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [currentPage, sort]);
  return (
    <div className="spending-records">
      <div className="spending-records-heading">
        <span>{count(records.length)} 笔消费</span>
        {scope !== "daily" && (
          <select
            aria-label="消费明细排序"
            value={sort}
            disabled={disabled}
            onChange={(event) => {
              change({
                sort: event.target.value === "amount" ? "amount" : "date",
                page: 1,
              });
            }}
          >
            <option value="date">按使用日期</option>
            <option value="amount">按金额从高到低</option>
          </select>
        )}
      </div>
      <div
        ref={scroller}
        data-scroll-key={
          scope === "daily" ? "overview-day" : "category-records"
        }
        className="table-scroll"
        role="region"
        aria-label="滚动消费明细"
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th>消费 / 使用日期</th>
              <th>支付渠道</th>
              <th>分类</th>
              <th className="amount-cell">本人净花费</th>
            </tr>
          </thead>
          <tbody>
            {sorted
              .slice((currentPage - 1) * 50, currentPage * 50)
              .map((record) => (
                <tr
                  key={record.id}
                  className={`bill-row${selected === record.id ? " selected" : ""}`}
                  tabIndex={disabled ? -1 : 0}
                  aria-selected={selected === record.id}
                  aria-label={`${record.description || record.counterparty}，${money(record.personal_net_cents)}`}
                  onClick={() => {
                    if (!disabled) onSelect(record.id);
                  }}
                  onKeyDown={(event) => {
                    if (!disabled && ["Enter", " "].includes(event.key)) {
                      event.preventDefault();
                      onSelect(record.id);
                    }
                  }}
                >
                  <td>
                    <div
                      className="bill-description"
                      title={record.description || ""}
                    >
                      {record.description || record.counterparty}
                    </div>
                    <div
                      className="bill-meta"
                      title={record.counterparty || "商铺未提供"}
                    >
                      {record.effective_usage_date} ·{" "}
                      {record.counterparty || "商铺未提供"}
                    </div>
                  </td>
                  <td>
                    <SourcePill provider={record.source_provider} />
                  </td>
                  <td>
                    {[record.parent_category_name, record.category_name]
                      .filter(Boolean)
                      .join(" / ")}
                  </td>
                  <td className="amount-cell">
                    {money(record.personal_net_cents)}
                    {record.personal_net_cents !== record.amount_cents && (
                      <small className="amount-note">
                        原付款 {money(record.amount_cents)}
                      </small>
                    )}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
        {!records.length && <p className="spending-empty">{emptyMessage}</p>}
      </div>
      {pages > 1 && (
        <footer className="pagination">
          <span>
            第 {(currentPage - 1) * 50 + 1}—
            {Math.min(currentPage * 50, records.length)} 条
          </span>
          <div>
            <button
              className="icon-button"
              aria-label="消费明细上一页"
              disabled={disabled || currentPage <= 1}
              onClick={() => setPage(currentPage - 1)}
            >
              ‹
            </button>
            <form
              className="page-jump"
              onSubmit={(event) => {
                event.preventDefault();
                const next = Number(input);
                if (
                  !disabled &&
                  Number.isSafeInteger(next) &&
                  next >= 1 &&
                  next <= pages
                )
                  setPage(next);
                setInput(String(currentPage));
              }}
            >
              <input
                type="text"
                inputMode="numeric"
                aria-label="消费明细页码"
                value={input}
                disabled={disabled}
                onChange={(event) => setInput(event.target.value)}
              />
              <span>/ {pages}</span>
            </form>
            <button
              className="icon-button"
              aria-label="消费明细下一页"
              disabled={disabled || currentPage >= pages}
              onClick={() => setPage(currentPage + 1)}
            >
              ›
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}

function ringSegment(start: number, amount: number): string {
  const point = (radius: number, position: number) => {
    const angle = (position / 100) * Math.PI * 2 - Math.PI / 2;
    return `${100 + radius * Math.cos(angle)} ${100 + radius * Math.sin(angle)}`;
  };
  const middle = start + amount / 2;
  const end = start + amount;
  // Closed sectors keep pointer hit areas on their own colors, including a full ring.
  return [
    `M ${point(87.5, start)}`,
    `A 87.5 87.5 0 0 1 ${point(87.5, middle)}`,
    `A 87.5 87.5 0 0 1 ${point(87.5, end)}`,
    `L ${point(62.5, end)}`,
    `A 62.5 62.5 0 0 0 ${point(62.5, middle)}`,
    `A 62.5 62.5 0 0 0 ${point(62.5, start)}`,
    "Z",
  ].join(" ");
}

function CategoryRing({
  data,
  disabled,
  expanded,
  onSelect,
  annual,
}: {
  data: Spending | AnnualSpending;
  disabled: boolean;
  expanded: string | null;
  onSelect: (id: string) => void;
  annual: boolean;
}) {
  const [active, setActive] = useState<string | null>(null);
  const hovered = data.categories.find((category) => category.id === active);
  let offset = 0;
  return (
    <div className="category-chart">
      <svg
        className="category-ring"
        viewBox="0 0 200 200"
        role="group"
        aria-label={
          annual ? "本年各消费类别金额占比" : "本月各消费类别金额占比"
        }
      >
        <circle
          cx="100"
          cy="100"
          r="75"
          fill="none"
          stroke="#edf2f8"
          strokeWidth="25"
        />
        {data.categories.map((category, index) => {
          const amount = data.total_cents
            ? (category.amount_cents / data.total_cents) * 100
            : 0;
          const start = offset;
          offset += amount;
          return (
            <path
              key={category.id}
              d={ringSegment(start, amount)}
              fill={colors[index % colors.length]}
              className="category-segment"
              role="button"
              tabIndex={disabled ? -1 : 0}
              aria-disabled={disabled}
              aria-expanded={expanded === category.id}
              aria-controls="overview-spending-detail"
              aria-label={`${category.name}，${percent(category.amount_cents, data.total_cents)}，${money(category.amount_cents)}，查看消费明细`}
              onPointerEnter={() => setActive(category.id)}
              onPointerLeave={() => setActive(null)}
              onFocus={() => setActive(category.id)}
              onBlur={() => setActive(null)}
              onClick={() => {
                if (!disabled) onSelect(category.id);
              }}
              onKeyDown={(event) => {
                if (!disabled && ["Enter", " "].includes(event.key)) {
                  event.preventDefault();
                  onSelect(category.id);
                }
              }}
            />
          );
        })}
        <text x="100" y="97" textAnchor="middle" className="ring-count">
          {count(data.bill_count)}
        </text>
        <text x="100" y="120" textAnchor="middle" className="ring-label">
          笔已确认消费
        </text>
      </svg>
      {hovered && (
        <div className="category-tooltip" role="tooltip">
          {hovered.name} · {percent(hovered.amount_cents, data.total_cents)} ·{" "}
          {money(hovered.amount_cents)}
        </div>
      )}
    </div>
  );
}

type Props = {
  revision: number;
  saving: boolean;
  selected: string | null;
  onSelect: (id: string) => void;
  onBeforeMonthChange: () => boolean;
  onEditCategory?: (id: string) => void;
  onReady?: (ready: boolean) => void;
  onMonthLoaded?: (month: string) => void;
  token?: string;
  onFilterDirty?: (dirty: boolean) => void;
  onFilterBusy?: (busy: boolean) => void;
};

export function SpendingOverview({
  revision,
  saving,
  selected,
  onSelect,
  onBeforeMonthChange,
  onEditCategory,
  onReady,
  onMonthLoaded,
  token = "",
  onFilterDirty,
  onFilterBusy,
}: Props) {
  const { state: navigation, change } = useOverviewNavigation();
  const { month, year, expanded, child } = navigation;
  const [data, setData] = useState<Spending | AnnualSpending | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [filterOpen, setFilterOpen] = useState(false);
  useEffect(() => {
    setFilterOpen(false);
  }, [navigation]);
  const sequence = useRef(0);
  const initialMonth = useRef<string | undefined>(undefined);
  const loaded = useRef<{
    period: string;
    revision: number;
    reload: number;
  } | null>(null);
  useEffect(() => {
    const requestedPeriod = year ?? month ?? initialMonth.current;
    if (
      loaded.current &&
      loaded.current.period === requestedPeriod &&
      loaded.current.revision === revision &&
      loaded.current.reload === reload
    ) {
      setLoading(false);
      setError("");
      return;
    }
    const request = ++sequence.current;
    setLoading(true);
    setError("");
    const response = year
      ? api.annualSpending(year)
      : api.spending(month ?? initialMonth.current);
    void response
      .then((result) => {
        if (request === sequence.current) {
          if ("month" in result) {
            initialMonth.current ??= result.month;
            onMonthLoaded?.(result.month);
          }
          loaded.current = {
            period: "year" in result ? result.year : result.month,
            revision,
            reload,
          };
          setData(result);
        }
      })
      .catch((error) => {
        if (request === sequence.current) setError(errorMessage(error));
      })
      .finally(() => {
        if (request === sequence.current) setLoading(false);
      });
    return () => {
      ++sequence.current;
    };
  }, [month, year, revision, reload, onMonthLoaded]);
  const current =
    data &&
    (year
      ? "year" in data && data.year === year
      : "month" in data && (!month || month === data.month))
      ? data
      : null;
  const monthly = current && "month" in current ? current : null;
  const annual = current && "year" in current ? current : null;
  const availableYears = year
    ? [
        ...new Set([
          year,
          ...(data && "available_years" in data ? data.available_years : []),
        ]),
      ]
        .sort()
        .reverse()
    : [];
  const displayedMonth = month ?? monthly?.month ?? "";
  const period = year ? { year } : { month: displayedMonth };
  const selectedDay = monthly?.days.find(
    (entry) => Number(entry.date.slice(-2)) === navigation.day,
  );
  const selectedCategory = selectedDay
    ? undefined
    : current?.categories.find((category) => category.id === expanded);
  const selectedChild = selectedCategory?.children.find(
    (item) => item.id === child,
  );
  const detailTitle = selectedDay
    ? `${selectedDay.date} 的消费`
    : (selectedCategory?.name ?? "消费明细");
  const detailAmount =
    selectedDay?.amount_cents ??
    selectedChild?.amount_cents ??
    selectedCategory?.amount_cents;
  useEffect(() => {
    onReady?.(!loading && (!!current || !!error));
  }, [loading, current, error, onReady]);
  function changeMonth(value: string) {
    if (
      !/^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/.test(value) ||
      value === displayedMonth ||
      saving ||
      !onBeforeMonthChange()
    )
      return;
    change({
      year: undefined,
      month: value,
      day: null,
      expanded: null,
      child: null,
    });
  }
  function changeYear(value: string) {
    if (
      !/^[1-9][0-9]{3}$/.test(value) ||
      value === year ||
      saving ||
      !onBeforeMonthChange()
    )
      return;
    change({
      year: value,
      month: undefined,
      day: null,
      expanded: null,
      child: null,
    });
  }
  const highest = Math.max(
    1,
    ...(monthly?.days.map((d) => d.amount_cents) ?? []),
  );
  const firstWeekday = displayedMonth
    ? (new Date(displayedMonth + "-01T00:00:00Z").getUTCDay() + 6) % 7
    : 0;
  const busy = saving || loading || !!error;
  const categoryChart = current && (
    <CategoryRing
      key={year ?? displayedMonth}
      data={current}
      annual={!!year}
      disabled={busy}
      expanded={selectedCategory?.id ?? null}
      onSelect={(id) => {
        if (id !== selectedCategory?.id)
          change({ ...period, day: null, expanded: id, child: null });
      }}
    />
  );
  return (
    <section
      className="spending-overview"
      aria-label="消费概览"
      aria-busy={loading}
    >
      <div className="spending-toolbar">
        <div className="spending-month-summary">
          {year ? (
            <select
              className="year-select"
              aria-label="消费年份"
              value={year}
              disabled={saving}
              onChange={(event) => changeYear(event.target.value)}
            >
              {availableYears.map((value) => (
                <option key={value} value={value}>
                  {value}年
                </option>
              ))}
            </select>
          ) : (
            <div className="month-control">
              <button
                className="icon-button"
                aria-label="上个月"
                disabled={
                  saving || !displayedMonth || displayedMonth === "1000-01"
                }
                onClick={() => changeMonth(shiftedMonth(displayedMonth, -1))}
              >
                ‹
              </button>
              <div className="month-field">
                <span aria-hidden="true">
                  {displayedMonth
                    ? `${displayedMonth.slice(0, 4)}年${Number(displayedMonth.slice(5))}月`
                    : "选择月份"}{" "}
                  ▾
                </span>
                <input
                  type="month"
                  min="1000-01"
                  max="9999-12"
                  aria-label="消费月份"
                  value={displayedMonth}
                  disabled={saving}
                  onClick={(event) => event.currentTarget.showPicker?.()}
                  onChange={(event) => changeMonth(event.target.value)}
                />
              </div>
              <button
                className="icon-button"
                aria-label="下个月"
                disabled={
                  saving || !displayedMonth || displayedMonth === "9999-12"
                }
                onClick={() => changeMonth(shiftedMonth(displayedMonth, 1))}
              >
                ›
              </button>
            </div>
          )}
          {current && !error && (
            <p
              className="spending-total-amount"
              aria-label={year ? "本年总消费" : "本月总消费"}
            >
              {money(current.total_cents)}
            </p>
          )}
        </div>
        <div className="spending-toolbar-actions">
          {!year && (
            <button
              className={`monthly-filter-button${monthly?.excluded_records.length ? " active" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={filterOpen}
              disabled={busy || !monthly}
              onClick={() => {
                if (onBeforeMonthChange()) setFilterOpen(true);
              }}
            >
              排除支出
              {monthly?.excluded_records.length
                ? `（${monthly.excluded_records.length}）`
                : ""}
            </button>
          )}
          <span className="usage-badge">按使用日期 · 仅支出</span>
          <button
            className="quiet-button"
            disabled={saving || loading}
            onClick={() => setReload(reload + 1)}
          >
            ↻ 刷新概览
          </button>
        </div>
      </div>
      {monthly && monthly.excluded_records.length > 0 && !error && (
        <div
          className="monthly-filter-note"
          role="note"
          aria-label="月度排除摘要"
        >
          已按本月清单排除 {monthly.excluded_records.length} 笔 ·{" "}
          {money(monthly.unfiltered_total_cents - monthly.total_cents)}； 原总额{" "}
          {money(monthly.unfiltered_total_cents)}。账单和年度统计保持不变。
        </div>
      )}
      {filterOpen && monthly && (
        <MonthlySpendingFilter
          key={monthly.month}
          data={monthly}
          token={token}
          onDirty={onFilterDirty}
          onBusy={onFilterBusy}
          onClose={() => setFilterOpen(false)}
          onSaved={(result) => {
            setData(result);
            setFilterOpen(false);
          }}
        />
      )}
      {error ? (
        <div className="spending-error" role="alert">
          {error}
          <button
            className="secondary-button"
            onClick={() => setReload(reload + 1)}
          >
            重试
          </button>
        </div>
      ) : !current ? (
        <p className="spending-empty" role="status">
          正在读取{year ? "年度" : "月度"}消费…
        </p>
      ) : (
        <>
          {(current.unconfirmed_count > 0 ||
            current.unallocated_refund_count > 0) && (
            <div className="spending-caveat" role="note">
              {current.unconfirmed_count > 0 && (
                <p>
                  {year ? "本年" : "本月"}还有{" "}
                  {count(current.unconfirmed_count)}{" "}
                  条记录未确认，未计入以上金额；当前不是完整{year ? "年" : "月"}
                  账单。
                </p>
              )}
              {current.unallocated_refund_count > 0 && (
                <p>
                  另有 {current.unallocated_refund_count}{" "}
                  笔已确认退款尚未完整关联原消费，未关联部分未从统计扣减。
                </p>
              )}
            </div>
          )}
          <div
            className={`spending-columns${selectedDay || selectedCategory ? " has-spending-detail" : ""}`}
          >
            {annual ? (
              <section
                className="spending-card annual-months-card"
                aria-label="每月消费"
              >
                <div className="calendar-overview">
                  <div className="annual-months">
                    {annual.months.map((item) => (
                      <button
                        key={item.month}
                        disabled={busy}
                        aria-label={`${item.month}，消费${money(item.amount_cents)}，${item.bill_count}笔，查看月度消费`}
                        onClick={() => changeMonth(item.month)}
                      >
                        <span>{Number(item.month.slice(5))}月</span>
                        <strong>{money(item.amount_cents)}</strong>
                        <small>{count(item.bill_count)} 笔消费</small>
                      </button>
                    ))}
                  </div>
                  {categoryChart}
                </div>
              </section>
            ) : (
              monthly && (
                <section
                  className="spending-card calendar-card"
                  aria-label="每日消费"
                >
                  <div className="calendar-overview">
                    <div className="spending-calendar">
                      <div className="calendar-weekdays">
                        {["一", "二", "三", "四", "五", "六", "日"].map(
                          (label) => (
                            <span key={label}>{label}</span>
                          ),
                        )}
                      </div>
                      <div className="calendar-days">
                        {Array.from({ length: firstWeekday }, (_, i) => (
                          <span key={`blank-${i}`} aria-hidden="true" />
                        ))}
                        {monthly.days.map((date) => (
                          <button
                            key={date.date}
                            disabled={busy}
                            aria-pressed={selectedDay === date}
                            aria-controls="overview-spending-detail"
                            aria-label={`${date.date}，消费${money(date.amount_cents)}，${date.bill_count}笔`}
                            className={`calendar-day heat-${date.amount_cents === 0 ? 0 : date.amount_cents >= highest * 0.65 ? 3 : date.amount_cents >= highest * 0.3 ? 2 : 1}${selectedDay === date ? " selected" : ""}`}
                            onClick={() =>
                              change({
                                ...period,
                                day:
                                  selectedDay === date
                                    ? null
                                    : Number(date.date.slice(-2)),
                                expanded: null,
                                child: null,
                              })
                            }
                          >
                            <span>{Number(date.date.slice(-2))}</span>
                            <small>
                              {date.amount_cents
                                ? money(date.amount_cents).replace("¥", "")
                                : "—"}
                            </small>
                          </button>
                        ))}
                      </div>
                    </div>
                    {categoryChart}
                  </div>
                </section>
              )
            )}
            <section
              className="spending-card spending-detail"
              id="overview-spending-detail"
              aria-label="消费明细"
            >
              <div className="spending-detail-heading">
                <h2 aria-live="polite">{detailTitle}</h2>
                {detailAmount !== undefined && (
                  <strong>{money(detailAmount)}</strong>
                )}
                {selectedCategory && onEditCategory && (
                  <button
                    className="quiet-button spending-edit-category"
                    disabled={busy}
                    onClick={() => onEditCategory(selectedCategory.id)}
                  >
                    编辑分类
                  </button>
                )}
                {(selectedDay || selectedCategory) && (
                  <button
                    className="quiet-button spending-clear-selection"
                    disabled={busy}
                    onClick={() =>
                      change({
                        ...period,
                        day: null,
                        expanded: null,
                        child: null,
                      })
                    }
                  >
                    清除选择
                  </button>
                )}
              </div>
              {selectedCategory && (
                <div
                  className="subcategory-filters"
                  aria-label="小类筛选"
                  role="group"
                >
                  <button
                    className={!selectedChild ? "active" : ""}
                    aria-pressed={!selectedChild}
                    disabled={busy}
                    onClick={() => change({ ...period, child: null })}
                  >
                    全部
                  </button>
                  {selectedCategory.children.map((item) => (
                    <button
                      key={item.id}
                      className={selectedChild?.id === item.id ? "active" : ""}
                      aria-pressed={selectedChild?.id === item.id}
                      disabled={busy}
                      onClick={() => change({ ...period, child: item.id })}
                    >
                      {item.name}
                      <small>{money(item.amount_cents)}</small>
                    </button>
                  ))}
                </div>
              )}
              {selectedDay || selectedCategory ? (
                <SpendingRecords
                  key={
                    selectedDay?.date ??
                    `${selectedCategory?.id}:${selectedChild?.id}`
                  }
                  scope={selectedDay ? "daily" : "category"}
                  emptyMessage={
                    selectedDay
                      ? "这一天没有已确认的消费。"
                      : "该分类没有已确认的消费。"
                  }
                  records={current.records.filter((record) =>
                    selectedDay
                      ? record.effective_usage_date === selectedDay.date
                      : record.root_category_id === selectedCategory?.id &&
                        (!selectedChild ||
                          record.category_id === selectedChild.id),
                  )}
                  disabled={busy}
                  selected={selected}
                  onSelect={onSelect}
                />
              ) : (
                <p className="spending-empty">
                  {!current.categories.length
                    ? `${year ? "本年" : "本月"}暂没有已确认的有效消费。`
                    : annual
                      ? "点击环形图中的分类查看明细。"
                      : "点击日历日期或环形图中的分类查看明细。"}
                </p>
              )}
            </section>
          </div>
        </>
      )}
    </section>
  );
}

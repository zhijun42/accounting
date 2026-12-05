import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { TestApp as App } from "./renderApp";
import { api } from "../api";
import {
  SpendingOverview,
  SpendingRecords,
} from "../components/SpendingOverview";
import type { Detail, Spending } from "../models";
import { bill, categories, detailFor, listFor } from "./fixtures";
import { spendingFor, spendingRecord } from "./spendingFixtures";

beforeEach(() => {
  vi.spyOn(api, "spending").mockResolvedValue(spendingFor());
});
function overview(props = {}) {
  return (
    <SpendingOverview
      revision={0}
      saving={false}
      selected={null}
      onSelect={vi.fn()}
      onBeforeMonthChange={() => true}
      {...props}
    />
  );
}
it("shows consistent monthly, daily and category amounts using usage dates", async () => {
  const user = userEvent.setup();
  render(overview());
  expect(await screen.findByLabelText("本月总消费")).toHaveTextContent(
    "¥328.00",
  );
  expect(
    screen.getByRole("button", { name: "2026-09-11，消费¥328.00，1笔" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("note")).toHaveTextContent("4 条记录未确认");
  expect(screen.getByLabelText("本月总消费").parentElement).toContainElement(
    screen.getByLabelText("消费月份"),
  );
  expect(screen.queryByText("让消费回到生活发生的那一天")).toBeNull();
  await user.click(screen.getByRole("button", { name: /^文化休闲，/ }));
  const row = screen.getByRole("row", { name: /虚构秋日演出/ });
  expect(row).toHaveTextContent("2026-09-11");
  expect(row).not.toHaveTextContent("2026-08-01");
  expect(row).toHaveTextContent("原付款 ¥488.00");
  expect(within(row).getAllByRole("cell")).toHaveLength(4);
  expect(within(row).getAllByRole("cell")[0]).toHaveTextContent("虚构剧院");
  expect(within(row).getAllByRole("cell")[0]).not.toHaveTextContent("支付宝");
  expect(within(row).getAllByRole("cell")[1]).toHaveTextContent("支付宝");
  expect(screen.getByRole("region", { name: "滚动消费明细" })).toContainElement(
    row,
  );
});
it.each(["daily", "category"])(
  "shows the merchant, not repeated payment-date hints, in %s records",
  async (view) => {
    const user = userEvent.setup();
    vi.mocked(api.spending).mockResolvedValue(
      spendingFor([
        {
          ...spendingRecord,
          usage_date_source: "payment_default",
        },
      ]),
    );
    render(overview());
    await user.click(
      await screen.findByRole("button", {
        name: view === "daily" ? /2026-09-11，/ : /^文化休闲，/,
      }),
    );
    const row = screen.getByRole("row", { name: /虚构秋日演出/ });
    expect(row).toHaveTextContent("2026-09-11 · 虚构剧院");
    expect(row).not.toHaveTextContent("沿用支付日期");
    expect(
      screen.getByRole("columnheader", { name: "支付渠道" }),
    ).toBeInTheDocument();
  },
);
it("shows one segment tooltip and switches the same panel between category and day", async () => {
  const user = userEvent.setup();
  vi.mocked(api.spending).mockResolvedValue(
    spendingFor([
      spendingRecord,
      {
        ...spendingRecord,
        id: "food",
        description: "虚构午餐",
        root_category_id: "food",
        root_category_name: "餐饮美食",
        category_id: "food",
        category_name: "餐饮美食",
        personal_net_cents: 1000,
      },
    ]),
  );
  render(overview());
  const calendar = await screen.findByRole("region", { name: "每日消费" });
  const chart = within(calendar).getByRole("group", {
    name: "本月各消费类别金额占比",
  });
  const segment = within(chart).getByRole("button", { name: /餐饮美食，/ });
  const detail = screen.getByRole("region", { name: "消费明细" });
  const day = within(calendar).getByRole("button", { name: /^2026-09-11，/ });
  await user.hover(segment);
  expect(screen.getByRole("tooltip")).toHaveTextContent(
    "餐饮美食 · 3.0% · ¥10.00",
  );
  expect(segment.querySelector("title")).toBeNull();
  await user.unhover(segment);
  expect(screen.queryByRole("tooltip")).toBeNull();
  await user.click(segment);
  expect(segment).toHaveAttribute("aria-expanded", "true");
  expect(
    within(detail).getByRole("row", { name: /虚构午餐/ }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("row", { name: /虚构秋日演出/ })).toBeNull();
  await user.click(day);
  expect(segment).toHaveAttribute("aria-expanded", "false");
  expect(day).toHaveAttribute("aria-pressed", "true");
  expect(
    within(detail).getByRole("heading", { name: "2026-09-11 的消费" }),
  ).toBeInTheDocument();
  expect(
    within(detail).getByRole("row", { name: /虚构秋日演出/ }),
  ).toBeInTheDocument();
  expect(within(calendar).queryByRole("table")).toBeNull();
  await user.click(segment);
  expect(day).toHaveAttribute("aria-pressed", "false");
  expect(
    within(detail).getByRole("heading", { name: "餐饮美食" }),
  ).toBeInTheDocument();
  expect(screen.getAllByRole("table")).toHaveLength(1);
});
it("makes ring sectors keyboard accessible and ignores them while saving", async () => {
  const rendered = render(overview());
  const chart = await screen.findByRole("group", {
    name: "本月各消费类别金额占比",
  });
  const segment = within(chart).getByRole("button", { name: /文化休闲，/ });
  expect(segment).toHaveAttribute("tabindex", "0");
  fireEvent.focus(segment);
  expect(screen.getByRole("tooltip")).toHaveTextContent("文化休闲");
  fireEvent.keyDown(segment, { key: "Enter" });
  expect(screen.getByRole("row", { name: /虚构秋日演出/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "清除选择" }));
  rendered.rerender(overview({ saving: true }));
  expect(segment).toHaveAttribute("aria-disabled", "true");
  expect(segment).toHaveAttribute("tabindex", "-1");
  fireEvent.click(segment);
  fireEvent.keyDown(segment, { key: " " });
  expect(screen.queryByRole("row", { name: /虚构秋日演出/ })).toBeNull();
  rendered.rerender(overview());
  fireEvent.keyDown(segment, { key: " " });
  expect(screen.getByRole("row", { name: /虚构秋日演出/ })).toBeInTheDocument();
});
it("opens only the selected usage day's records and handles empty days", async () => {
  const user = userEvent.setup();
  render(overview());
  await user.click(await screen.findByRole("button", { name: /2026-09-11，/ }));
  expect(screen.getByRole("row", { name: /虚构秋日演出/ })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /2026-09-01，/ }));
  expect(screen.queryByRole("row", { name: /虚构秋日演出/ })).toBeNull();
  expect(screen.getByText("这一天没有已确认的消费。")).toBeInTheDocument();
});
it.each([
  ["2026-06", 0],
  ["2026-09", 1],
  ["2024-02", 3],
  ["2026-11", 6],
])(
  "starts calendar weeks on Monday and aligns %s after %s blank cells",
  async (month, blanks) => {
    vi.mocked(api.spending).mockResolvedValue(spendingFor([], month));
    render(overview());
    await screen.findByLabelText("本月总消费");
    const calendar = screen.getByRole("region", { name: "每日消费" });
    expect(
      [...calendar.querySelectorAll(".calendar-weekdays span")].map(
        (element) => element.textContent,
      ),
    ).toEqual(["一", "二", "三", "四", "五", "六", "日"]);
    const days = calendar.querySelector(".calendar-days")!;
    expect(days.querySelectorAll('span[aria-hidden="true"]')).toHaveLength(
      blanks,
    );
    expect(days.children[Number(blanks)]).toHaveAttribute(
      "aria-label",
      `${month}-01，消费¥0.00，0笔`,
    );
  },
);
it("keeps both sort choices for category details and defaults to amount", async () => {
  const user = userEvent.setup();
  vi.mocked(api.spending).mockResolvedValue(
    spendingFor([
      spendingRecord,
      {
        ...spendingRecord,
        id: "cheaper-later",
        description: "虚构较新小额消费",
        personal_net_cents: 1000,
        paid_at: "2026-09-11T10:00:00Z",
      },
    ]),
  );
  render(overview());
  await user.click(
    await screen.findByRole("button", {
      name: /^文化休闲，/,
    }),
  );
  const sort = screen.getByLabelText("消费明细排序");
  expect(sort).toHaveValue("amount");
  const first = () => screen.getAllByRole("row")[1];
  expect(first()).toHaveTextContent("虚构秋日演出");
  await user.selectOptions(sort, "date");
  expect(first()).toHaveTextContent("虚构较新小额消费");
});

it("renders daily spending records in descending personal net amount without a sort control", () => {
  render(
    <SpendingRecords
      scope="daily"
      records={[
        {
          ...spendingRecord,
          id: "cheaper-later",
          description: "虚构小额消费",
          amount_cents: 90000,
          personal_net_cents: 1000,
          paid_at: "2026-09-11T10:00:00Z",
        },
        {
          ...spendingRecord,
          id: "medium",
          description: "虚构中额消费",
          personal_net_cents: 20000,
        },
        spendingRecord,
      ]}
      selected={null}
      disabled={false}
      onSelect={vi.fn()}
    />,
  );
  expect(screen.queryByRole("combobox", { name: "消费明细排序" })).toBeNull();
  const rows = within(screen.getByRole("table")).getAllByRole("row");
  expect(rows.slice(1).map((row) => row.getAttribute("aria-label"))).toEqual([
    "虚构秋日演出，¥328.00",
    "虚构中额消费，¥200.00",
    "虚构小额消费，¥10.00",
  ]);
});
it("filters child categories without changing the month's total", async () => {
  const user = userEvent.setup();
  vi.mocked(api.spending).mockResolvedValue(
    spendingFor([
      {
        ...spendingRecord,
        root_category_id: "sport",
        root_category_name: "运动户外",
        parent_category_name: "运动户外",
        category_id: "climbing",
        category_name: "攀岩",
      },
      {
        ...spendingRecord,
        id: "swim",
        description: "虚构游泳",
        personal_net_cents: 1000,
        root_category_id: "sport",
        root_category_name: "运动户外",
        parent_category_name: "运动户外",
        category_id: "swimming",
        category_name: "游泳",
      },
    ]),
  );
  render(overview());
  await user.click(await screen.findByRole("button", { name: /^运动户外，/ }));
  await user.click(screen.getByRole("button", { name: /游泳¥/ }));
  expect(screen.getByRole("row", { name: /虚构游泳/ })).toBeInTheDocument();
  expect(screen.queryByRole("row", { name: /虚构秋日演出/ })).toBeNull();
  expect(screen.getByLabelText("本月总消费")).toHaveTextContent("¥338.00");
});
it("paginates expanded records with Enter only and resets scroll on page changes", async () => {
  const user = userEvent.setup();
  vi.mocked(api.spending).mockResolvedValue(
    spendingFor(
      Array.from({ length: 101 }, (_, index) => ({
        ...spendingRecord,
        id: `record-${String(index).padStart(3, "0")}`,
        description: `虚构消费${index}`,
        personal_net_cents: index + 1,
      })),
    ),
  );
  render(overview());
  await user.click(await screen.findByRole("button", { name: /^文化休闲，/ }));
  const scroll = screen.getByRole("region", { name: "滚动消费明细" });
  scroll.scrollTop = 400;
  const input = screen.getByLabelText("消费明细页码");
  expect(input).toHaveAttribute("type", "text");
  expect(screen.queryByRole("button", { name: "跳转" })).toBeNull();
  await user.clear(input);
  await user.type(input, "3{Enter}");
  expect(screen.getByRole("row", { name: /虚构消费0，/ })).toBeInTheDocument();
  expect(scroll.scrollTop).toBe(0);
  expect(screen.getByRole("button", { name: "消费明细下一页" })).toBeDisabled();
  await user.clear(input);
  await user.type(input, "99{Enter}");
  expect(input).toHaveValue("3");
  await user.selectOptions(screen.getByLabelText("消费明细排序"), "date");
  expect(input).toHaveValue("1");
  expect(screen.getAllByRole("row")[1]).toHaveTextContent("虚构消费0");
  await user.selectOptions(screen.getByLabelText("消费明细排序"), "amount");
  expect(screen.getAllByRole("row")[1]).toHaveTextContent("虚构消费100");
});
it("keeps scroll when amounts refresh without changing the expanded category", async () => {
  const user = userEvent.setup();
  const rendered = render(overview());
  await user.click(await screen.findByRole("button", { name: /^文化休闲，/ }));
  const scroll = screen.getByRole("region", { name: "滚动消费明细" });
  scroll.scrollTop = 250;
  vi.mocked(api.spending).mockResolvedValue(
    spendingFor([{ ...spendingRecord, personal_net_cents: 30000 }]),
  );
  rendered.rerender(overview({ revision: 1 }));
  await waitFor(() =>
    expect(screen.getByLabelText("本月总消费")).toHaveTextContent("¥300.00"),
  );
  expect(scroll.scrollTop).toBe(250);
  expect(api.spending).toHaveBeenLastCalledWith("2026-09");
});
it("discards late month responses and supports month navigation", async () => {
  let resolveOctober!: (data: Spending) => void;
  vi.mocked(api.spending).mockImplementation(async (month) =>
    month === "2026-10"
      ? new Promise((resolve) => {
          resolveOctober = resolve;
        })
      : spendingFor([], month ?? "2026-09"),
  );
  render(overview());
  await screen.findByLabelText("本月总消费");
  fireEvent.change(screen.getByLabelText("消费月份"), {
    target: { value: "2026-10" },
  });
  await waitFor(() => expect(api.spending).toHaveBeenLastCalledWith("2026-10"));
  fireEvent.change(screen.getByLabelText("消费月份"), {
    target: { value: "2026-11" },
  });
  await screen.findByLabelText("本月总消费");
  await act(async () =>
    resolveOctober(spendingFor([spendingRecord], "2026-10")),
  );
  expect(screen.getByLabelText("消费月份")).toHaveValue("2026-11");
  expect(screen.getByLabelText("本月总消费")).toHaveTextContent("¥0.00");
});
it("respects unsaved-draft month guards and saving disables controls", async () => {
  const before = vi.fn().mockReturnValue(false);
  const rendered = render(overview({ onBeforeMonthChange: before }));
  await screen.findByLabelText("本月总消费");
  fireEvent.change(screen.getByLabelText("消费月份"), {
    target: { value: "2026-11" },
  });
  expect(before).toHaveBeenCalledOnce();
  expect(api.spending).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText("消费月份")).toHaveValue("2026-09");
  rendered.rerender(overview({ saving: true }));
  expect(screen.getByRole("button", { name: "下个月" })).toBeDisabled();
  expect(screen.getByRole("button", { name: /^文化休闲，/ })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
});
it("reports failures, retries and renders an empty month's calendar", async () => {
  const user = userEvent.setup();
  vi.mocked(api.spending)
    .mockRejectedValueOnce(new Error("虚构读取失败"))
    .mockResolvedValue(spendingFor([], "2024-02"));
  render(overview());
  expect(await screen.findByRole("alert")).toHaveTextContent("虚构读取失败");
  await user.click(screen.getByRole("button", { name: "重试" }));
  expect(
    await screen.findByRole("button", { name: "2024-02-29，消费¥0.00，0笔" }),
  ).toBeInTheDocument();
  expect(screen.getByText("本月暂没有已确认的有效消费。")).toBeInTheDocument();
});
function mockOverviewApp() {
  vi.spyOn(api, "session").mockResolvedValue({
    csrf_token: "fictional-token",
    database: "fictional.sqlite3",
  });
  vi.spyOn(api, "categories").mockResolvedValue({ categories });
  vi.spyOn(api, "list").mockResolvedValue(listFor());
  const confirmed = {
    ...bill,
    id: spendingRecord.id,
    description: spendingRecord.description,
    kind: "expense" as const,
    category_id: "culture",
    review_status: "user_confirmed" as const,
    personal_base_cents: 1200,
    usage_date: "2026-09-11",
    effective_usage_date: "2026-09-11",
  };
  vi.spyOn(api, "detail").mockResolvedValue(detailFor(confirmed));
  return confirmed;
}
it("opens existing editing controls from the default overview and refreshes totals after usage changes", async () => {
  const user = userEvent.setup();
  const confirmed = mockOverviewApp();
  vi.spyOn(api, "update").mockImplementation(async (_id, payload) => {
    vi.mocked(api.spending).mockResolvedValue(spendingFor([]));
    return detailFor({
      ...confirmed,
      revision: 2,
      usage_date: payload.usage_date,
    });
  });
  render(<App />);
  await user.click(await screen.findByRole("button", { name: /^文化休闲，/ }));
  await user.click(screen.getByRole("row", { name: /虚构秋日演出/ }));
  const usage = await screen.findByLabelText("使用日期");
  fireEvent.change(usage, { target: { value: "2026-11-08" } });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await user.click(screen.getByRole("button", { name: "下个月" }));
  expect(confirm).toHaveBeenCalledOnce();
  expect(usage).toHaveValue("2026-11-08");
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  await waitFor(() =>
    expect(screen.getByLabelText("本月总消费")).toHaveTextContent("¥0.00"),
  );
  expect(api.update).toHaveBeenCalledWith(
    confirmed.id,
    expect.objectContaining({ usage_date: "2026-11-08", confirm: false }),
    "fictional-token",
  );
  expect(screen.queryByRole("complementary", { name: "逐笔核对" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "账单核对" }));
  expect(
    await screen.findByRole("region", { name: "滚动账单记录" }),
  ).toBeInTheDocument();
});
it.each([false, true])(
  "closes the overview editor only after a successful save and preserves category scroll (confirm=%s)",
  async (confirm) => {
    const user = userEvent.setup();
    const confirmed = mockOverviewApp();
    let finish!: (result: Detail) => void;
    vi.spyOn(api, "update").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<App />);
    await user.click(
      await screen.findByRole("button", { name: /^文化休闲，/ }),
    );
    const scroll = screen.getByRole("region", { name: "滚动消费明细" });
    scroll.scrollTop = 250;
    await user.click(screen.getByRole("row", { name: /虚构秋日演出/ }));
    const title = await screen.findByLabelText("消费标题");
    await user.clear(title);
    await user.type(title, "虚构更新标题");
    vi.mocked(api.spending).mockResolvedValue(
      spendingFor([{ ...spendingRecord, description: "虚构更新标题" }]),
    );
    await user.click(
      screen.getByRole("button", { name: confirm ? "保存并确认" : "保存修改" }),
    );
    expect(
      screen.getByRole("complementary", { name: "逐笔核对" }),
    ).toBeInTheDocument();
    expect(scroll.scrollTop).toBe(250);
    await act(async () =>
      finish(
        detailFor({ ...confirmed, revision: 2, description: "虚构更新标题" }),
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "逐笔核对" }),
      ).toBeNull(),
    );
    expect(api.update).toHaveBeenCalledWith(
      confirmed.id,
      expect.objectContaining({ confirm, description: "虚构更新标题" }),
      "fictional-token",
    );
    expect(screen.getByRole("button", { name: /^文化休闲，/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByRole("region", { name: "滚动消费明细" })).toBe(scroll);
    expect(scroll.scrollTop).toBe(250);
    await user.click(await screen.findByRole("row", { name: /虚构更新标题/ }));
    expect(await screen.findByLabelText("消费标题")).toBeInTheDocument();
  },
);
it("keeps the overview draft on save failure and closes after retry", async () => {
  const user = userEvent.setup();
  const confirmed = mockOverviewApp();
  vi.spyOn(api, "update")
    .mockRejectedValueOnce(new Error("虚构保存失败"))
    .mockResolvedValue(detailFor({ ...confirmed, revision: 2 }));
  render(<App />);
  await user.click(await screen.findByRole("button", { name: /^文化休闲，/ }));
  await user.click(screen.getByRole("row", { name: /虚构秋日演出/ }));
  const title = await screen.findByLabelText("消费标题");
  await user.clear(title);
  await user.type(title, "虚构重试标题");
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("虚构保存失败");
  expect(title).toHaveValue("虚构重试标题");
  expect(
    screen.getByRole("complementary", { name: "逐笔核对" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("complementary", { name: "逐笔核对" }),
    ).toBeNull(),
  );
});
it("closes the saved overview editor even if sidebar counts cannot refresh", async () => {
  const user = userEvent.setup();
  const confirmed = mockOverviewApp();
  vi.spyOn(api, "update").mockResolvedValue(
    detailFor({ ...confirmed, revision: 2 }),
  );
  render(<App />);
  await user.click(await screen.findByRole("button", { name: /^文化休闲，/ }));
  await user.click(screen.getByRole("row", { name: /虚构秋日演出/ }));
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "补充备注",
  );
  vi.mocked(api.list).mockRejectedValueOnce(new Error("虚构计数失败"));
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  expect(await screen.findByRole("status")).toHaveTextContent(
    "修改已保存，侧栏计数刷新失败",
  );
  expect(screen.queryByRole("complementary", { name: "逐笔核对" })).toBeNull();
});

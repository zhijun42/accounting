import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { api } from "../api";
import { parseRoute, routeURL } from "../routing";
import type { HistoryEntry } from "../models";
import { bill, categories, detailFor, listFor } from "./fixtures";
import {
  annualSpendingFor,
  spendingFor,
  spendingRecord,
} from "./spendingFixtures";

beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(api, "session").mockResolvedValue({
    csrf_token: "fictional-token",
    database: "fictional.sqlite3",
  });
  vi.spyOn(api, "categories").mockResolvedValue({ categories });
  vi.spyOn(api, "list").mockImplementation(async (filters) => ({
    ...listFor(),
    page: filters.page,
    total: 101,
  }));
  vi.spyOn(api, "detail").mockImplementation(async (id) => ({
    ...detailFor({
      ...bill,
      id,
      kind: "expense",
      category_id: "culture",
      review_status: "user_confirmed",
      personal_base_cents: 1200,
    }),
    review_items: [],
  }));
  vi.spyOn(api, "spending").mockResolvedValue(spendingFor());
  vi.spyOn(api, "annualSpending").mockResolvedValue(annualSpendingFor());
  vi.spyOn(api, "categorySpending").mockImplementation(async (id) => ({
    category: categories.find((item) => item.id === id)!,
    total_cents: 32800 * 101,
    records: Array.from({ length: 101 }, (_, index) => ({
      ...spendingRecord,
      id: `record-${index}`,
      description: `虚构消费${index}`,
      personal_net_cents: 32800 - index,
    })),
  }));
  vi.spyOn(api, "history").mockResolvedValue({ items: [], next_before: null });
});
let entry = 0;
function open(path: string) {
  const router = createMemoryRouter([{ path: "*", element: <App /> }], {
    initialEntries: [
      {
        pathname: path.split("?")[0]!,
        search: path.includes("?") ? "?" + path.split("?")[1] : "",
        key: `route-test-${++entry}`,
      },
    ],
  });
  render(<RouterProvider router={router} />);
  return router;
}

it.each([
  [
    "/bills",
    "?status=all&period=scope&provider=all&kind=all&category=all&page=1",
    "/bills",
  ],
  ["/categories/culture", "?sort=amount&page=1", "/categories/culture"],
  ["/bills", "?status=all&period=10", "/bills?status=all&period=10"],
  ["/bills", "?period=10", "/bills?period=10"],
  [
    "/overview",
    "?month=2026-09&day=21&category=culture&sort=amount&page=1&daySort=date&dayPage=1",
    "/overview?month=2026-09&day=21",
  ],
  ["/overview", "?month=2026-02&day=30", "/overview?month=2026-02"],
  [
    "/overview",
    "?month=2026-09&day=21&daySort=amount&dayPage=2",
    "/overview?month=2026-09&day=21&dayPage=2",
  ],
  [
    "/bills",
    "?page=-1&provider=bad&q=%E6%94%80%E5%B2%A9",
    "/bills?q=%E6%94%80%E5%B2%A9",
  ],
  ["/update-history", "", "/update-history"],
  ["/update-history", "?bill=record-0", "/update-history?bill=record-0"],
  ["/overview", "?year=2026&month=2026-09&day=21", "/overview?year=2026"],
  ["/overview", "?year=invalid&month=2026-09", "/overview?month=2026-09"],
])(
  "canonicalizes %s%s without retaining defaults or invalid values",
  (path, search, expected) => {
    expect(routeURL(parseRoute(path, search))).toBe(expected);
  },
);

it("redirects root by replacing it, and navigates views using browser back and forward", async () => {
  const user = userEvent.setup();
  const router = open("/");
  await screen.findByLabelText("本月总消费");
  expect(router.state.location.pathname).toBe("/overview");
  expect(router.state.historyAction).toBe("REPLACE");
  await user.click(screen.getByRole("button", { name: "账单核对" }));
  expect(router.state.location.pathname).toBe("/bills");
  await screen.findByRole("region", { name: "滚动账单记录" });
  await user.click(screen.getByRole("button", { name: /消费概览/ }));
  expect(router.state.location.pathname).toBe("/overview");
  await user.click(await screen.findByRole("button", { name: /^文化休闲，/ }));
  await screen.findByRole("row", { name: /虚构秋日演出/ });
  expect(router.state.location.search).toBe("?month=2026-09&category=culture");
  await act(async () => {
    await router.navigate(-1);
  });
  expect(
    await screen.findByRole("heading", { name: "消费明细" }),
  ).toBeInTheDocument();
  await act(async () => {
    await router.navigate(1);
  });
  expect(
    await screen.findByRole("row", { name: /虚构秋日演出/ }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /修改记录/ }));
  expect(router.state.location.pathname).toBe("/update-history");
  expect(
    await screen.findByRole("heading", { name: "最近的修改" }),
  ).toBeInTheDocument();
});

it("protects an unsaved monthly filter when using browser back", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const save = vi
    .spyOn(api, "updateSpendingFilter")
    .mockResolvedValue(spendingFor());
  const router = open("/bills");
  await user.click(await screen.findByRole("button", { name: /消费概览/ }));
  await user.click(await screen.findByRole("button", { name: "排除支出" }));
  await user.click(screen.getByRole("checkbox", { name: /排除虚构秋日演出/ }));
  await act(() => router.navigate(-1));
  expect(confirm).toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/overview");
  expect(
    screen.getByRole("checkbox", { name: /排除虚构秋日演出/ }),
  ).toBeChecked();
  expect(save).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await act(() => router.navigate(-1));
  await waitFor(() => expect(router.state.location.pathname).toBe("/bills"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("edits a category in place and preserves period, subcategory, sort and scroll", async () => {
  const user = userEvent.setup();
  const climb = {
    ...spendingRecord,
    root_category_id: "sport",
    root_category_name: "运动户外",
    category_id: "climbing",
    category_name: "攀岩",
    parent_category_name: "运动户外",
  };
  const renamed = { ...categories[1]!, name: "户外活动", revision: 2 };
  vi.mocked(api.annualSpending)
    .mockResolvedValueOnce(annualSpendingFor([climb]))
    .mockResolvedValue(
      annualSpendingFor([
        {
          ...climb,
          root_category_name: renamed.name,
          parent_category_name: renamed.name,
        },
      ]),
    );
  vi.spyOn(api, "updateCategory").mockResolvedValue({
    id: renamed.id,
    categories: categories.map((item) =>
      item.id === renamed.id ? renamed : item,
    ),
  });
  const path =
    "/overview?year=2026&category=sport&subcategory=climbing&sort=date";
  const router = open(path);
  const scroller = await screen.findByRole("region", { name: "滚动消费明细" });
  scroller.scrollTop = 170;
  fireEvent.scroll(scroller);
  await user.click(screen.getByRole("button", { name: "编辑分类" }));
  const dialog = screen.getByRole("dialog", { name: "编辑分类 · 运动户外" });
  expect(dialog).toHaveTextContent("涵盖所有月份和年份");
  expect(within(dialog).queryByLabelText("所属大类")).toBeNull();
  expect(
    within(dialog).getByRole("button", { name: "编辑小类攀岩" }),
  ).toBeInTheDocument();
  expect(
    within(dialog).getByRole("button", { name: "删除小类攀岩" }),
  ).toBeInTheDocument();
  await user.clear(within(dialog).getByLabelText("分类名称"));
  await user.type(within(dialog).getByLabelText("分类名称"), renamed.name);
  await user.click(within(dialog).getByRole("button", { name: "保存分类" }));
  await screen.findByRole("heading", { name: renamed.name });
  expect(api.updateCategory).toHaveBeenCalledWith(
    "sport",
    renamed.name,
    "",
    1,
    "fictional-token",
  );
  expect(screen.getByRole("region", { name: "滚动消费明细" })).toBe(scroller);
  expect(scroller.scrollTop).toBe(170);
  expect(router.state.location.pathname + router.state.location.search).toBe(
    path,
  );
});

it("includes unused children in the category editor and previews deletion separately", async () => {
  const user = userEvent.setup();
  vi.mocked(api.categories).mockResolvedValue({
    categories: [
      ...categories,
      {
        id: "film",
        name: "电影",
        parent_id: "culture",
        parent_name: "文化休闲",
        revision: 1,
      },
    ],
  });
  vi.spyOn(api, "categoryDetail").mockResolvedValue({
    category: categories[0]!,
    bill_count: 2,
    archived_bill_count: 0,
    child_count: 1,
    delete_token: "a".repeat(64),
  });
  open("/overview?month=2026-09&category=culture");
  await user.click(await screen.findByRole("button", { name: "编辑分类" }));
  await user.click(screen.getByRole("button", { name: "编辑小类电影" }));
  expect(
    screen.getByRole("dialog", { name: "编辑分类 · 电影" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "取消" }));
  await user.click(screen.getByRole("button", { name: "删除分类" }));
  expect(
    screen.getByRole("dialog", { name: "删除「文化休闲」？" }),
  ).toHaveTextContent("所有月份和年份");
  await screen.findByLabelText("将关联账单迁移到");
  expect(screen.getByRole("button", { name: "确认删除分类" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(
    screen.getByRole("dialog", { name: "编辑分类 · 文化休闲" }),
  ).toBeInTheDocument();
});

it("blocks browser back while saving the monthly filter and unlocks after success", async () => {
  const user = userEvent.setup();
  let finish!: (result: ReturnType<typeof spendingFor>) => void;
  vi.spyOn(api, "updateSpendingFilter").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const router = open("/bills");
  await user.click(await screen.findByRole("button", { name: /消费概览/ }));
  await user.click(await screen.findByRole("button", { name: "排除支出" }));
  await user.click(screen.getByRole("checkbox", { name: /排除虚构秋日演出/ }));
  await user.click(screen.getByRole("button", { name: "保存排除清单" }));
  await act(() => router.navigate(-1));
  expect(router.state.location.pathname).toBe("/overview");
  expect(screen.getByRole("button", { name: "正在保存…" })).toBeDisabled();
  await act(async () => finish(spendingFor()));
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(() => router.navigate(-1));
  await waitFor(() => expect(router.state.location.pathname).toBe("/bills"));
});

it("opens only the day detail when an old link includes both day and category", async () => {
  const router = open("/overview?month=2026-09&day=21&category=culture");
  await screen.findByLabelText("本月总消费");
  expect(screen.getByRole("button", { name: /2026-09-21，/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(
    screen.getByRole("heading", { name: "2026-09-21 的消费" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^文化休闲，/ })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  expect(api.spending).toHaveBeenCalledWith("2026-09");
  expect(router.state.location.search).toBe("?month=2026-09&day=21");
});

it("defaults to monthly spending and remembers the month when switching periods", async () => {
  const user = userEvent.setup();
  const router = open("/overview?month=2026-09&day=21");
  await screen.findByLabelText("本月总消费");
  expect(screen.getByRole("button", { name: "月度消费" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(screen.queryByText("按使用日期，认识每个月的生活")).toBeNull();
  await user.click(screen.getByRole("button", { name: "年度消费" }));
  expect(router.state.location.search).toBe("?year=2026");
  expect(await screen.findByLabelText("本年总消费")).toHaveTextContent(
    "¥328.00",
  );
  expect(screen.getByRole("button", { name: "年度消费" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(api.annualSpending).toHaveBeenCalledWith("2026");
  await user.click(screen.getByRole("button", { name: "月度消费" }));
  await screen.findByLabelText("本月总消费");
  expect(router.state.location.search).toBe("?month=2026-09");
  await act(async () => {
    await router.navigate(-1);
  });
  await screen.findByLabelText("本年总消费");
  expect(screen.getByLabelText("消费年份")).toHaveValue("2026");
});

it("opens annual category deep links and restores the year after returning from a month", async () => {
  const user = userEvent.setup();
  const router = open("/overview?year=2026&category=culture");
  await screen.findByLabelText("本年总消费");
  expect(screen.getByRole("row", { name: /虚构秋日演出/ })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /2026-09，消费/ }));
  await screen.findByLabelText("本月总消费");
  expect(router.state.location.search).toBe("?month=2026-09");
  await act(async () => {
    await router.navigate(-1);
  });
  await screen.findByLabelText("本年总消费");
  expect(router.state.location.search).toBe("?year=2026&category=culture");
  expect(screen.getByRole("row", { name: /虚构秋日演出/ })).toBeInTheDocument();
});

it("restores the previous category detail when going back from a day", async () => {
  const user = userEvent.setup();
  const router = open("/overview?month=2026-09&category=culture");
  await user.click(await screen.findByRole("button", { name: /2026-09-11，/ }));
  expect(router.state.location.search).toBe("?month=2026-09&day=11");
  expect(screen.queryByRole("combobox", { name: "消费明细排序" })).toBeNull();
  await act(async () => {
    await router.navigate(-1);
  });
  expect(
    screen.queryByRole("heading", { name: "2026-09-11 的消费" }),
  ).toBeNull();
  expect(router.state.location.search).toBe("?month=2026-09&category=culture");
  expect(screen.getByRole("heading", { name: "文化休闲" })).toBeInTheDocument();
});

it("restores category paging, sort and nested scroll when returning from a bill", async () => {
  const user = userEvent.setup();
  const router = open("/categories/culture?page=2&sort=date");
  await screen.findByLabelText("消费明细页码");
  expect(screen.getByLabelText("消费明细排序")).toHaveValue("date");
  expect(screen.getByLabelText("消费明细页码")).toHaveValue("2");
  const scroller = screen.getByRole("region", { name: "滚动消费明细" });
  scroller.scrollTop = 280;
  fireEvent.scroll(scroller);
  expect(
    JSON.parse(
      sessionStorage.getItem("accounting.navigation-scroll.v1") ?? "{}",
    )[router.state.location.key]?.regions["category-records"],
  ).toBe(280);
  await user.click(screen.getAllByRole("row")[1]!);
  await screen.findByLabelText("消费标题");
  expect(new URLSearchParams(router.state.location.search).get("bill")).toMatch(
    /^record-/,
  );
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("complementary", { name: "逐笔核对" }),
    ).toBeNull(),
  );
  await waitFor(() =>
    expect(screen.getByRole("region", { name: "滚动消费明细" }).scrollTop).toBe(
      280,
    ),
  );
  expect(screen.getByLabelText("消费明细页码")).toHaveValue("2");
  expect(screen.getByLabelText("消费明细排序")).toHaveValue("date");
});

it("blocks browser back for a dirty bill, and proceeds only after discard approval", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const router = open("/categories/culture");
  await user.click(await screen.findByRole("row", { name: /虚构消费0，/ }));
  await user.type(await screen.findByLabelText("消费标题"), "未保存");
  const before = router.state.location.search;
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(router.state.location.search).toBe(before);
  expect(screen.getByLabelText("消费标题")).toHaveValue(
    bill.description + "未保存",
  );
  confirm.mockReturnValue(true);
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(screen.queryByLabelText("消费标题")).toBeNull());
  expect(router.state.location.search).toBe("");
});

it("restores bill search filters and scroll after browser back and asynchronous reload", async () => {
  const user = userEvent.setup();
  const router = open("/bills?status=confirmed&provider=wechat&page=2");
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 540;
  fireEvent.scroll(scroller);
  await user.type(
    screen.getByLabelText("搜索商户、商品或交易号"),
    "攀岩{Enter}",
  );
  await screen.findByLabelText("消费标题");
  expect(new URLSearchParams(router.state.location.search).get("q")).toBe(
    "攀岩",
  );
  await act(async () => {
    await router.navigate(-1);
  });
  await screen.findByLabelText("消费标题");
  expect(screen.getByLabelText("来源平台")).toHaveValue("wechat");
  expect(screen.getByLabelText("核对状态筛选")).toHaveValue("confirmed");
  expect(screen.getByLabelText("跳转页码")).toHaveValue(2);
  expect(screen.getByLabelText("搜索商户、商品或交易号")).toHaveValue("");
  expect(scroller.scrollTop).toBe(540);
});

it.each([
  ["ai_reviewed_pending", "AI已检查待核对"],
  ["ai_unreviewed_pending", "AI未检查待核对"],
  ["confirmed", "已确认"],
])(
  "opens the existing %s link with a selected status filter",
  async (status, label) => {
    open(`/bills?status=${status}`);
    await screen.findByLabelText("消费标题");
    expect(screen.getByLabelText("核对状态筛选")).toHaveValue(status);
    expect(screen.getByRole("heading", { name: label })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "账单核对" })).toHaveClass(
      "active",
    );
    expect(api.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ status }),
    );
  },
);

it("defaults a month with pending bills to both AI states and preserves a manual override", async () => {
  const user = userEvent.setup();
  const checked = {
    ...bill,
    description: "虚构已检查待核对",
    ai_reviewed: true,
  };
  const unchecked = {
    ...bill,
    id: "unchecked",
    description: "虚构未检查待核对",
  };
  const confirmed = {
    ...bill,
    id: "confirmed",
    description: "虚构已确认",
    review_status: "user_confirmed" as const,
  };
  const both = listFor([checked, unchecked]);
  const all = listFor([checked, unchecked, confirmed]);
  vi.mocked(api.list).mockImplementation(async (filters) => {
    if (filters.period === "09") return listFor([confirmed]);
    if (filters.period === "10" && filters.status === "pending")
      return { ...both, summary: all.summary };
    return all;
  });
  const router = open("/bills?status=ai_reviewed_pending");
  const month = await screen.findByLabelText("支付日期范围");
  await user.selectOptions(month, "10");
  await waitFor(() =>
    expect(router.state.location.search).toBe("?status=pending&period=10"),
  );
  expect(screen.getByLabelText("核对状态筛选")).toHaveValue("pending");
  expect(
    screen.getByRole("row", { name: /虚构已检查待核对/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("row", { name: /虚构未检查待核对/ }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("row", { name: /虚构已确认/ })).toBeNull();

  const status = screen.getByLabelText("核对状态筛选");
  await user.selectOptions(status, "all");
  await screen.findByRole("row", { name: /虚构已确认/ });
  expect(router.state.location.search).toBe("?status=all&period=10");
  await user.selectOptions(month, "09");
  await waitFor(() =>
    expect(router.state.location.search).toBe("?status=all&period=09"),
  );
  expect(status).toHaveValue("all");
  expect(screen.getByRole("row", { name: /虚构已确认/ })).toBeInTheDocument();
  await act(async () => {
    await router.navigate(-1);
  });
  expect(router.state.location.search).toBe("?status=all&period=10");
  await screen.findByRole("row", { name: /虚构已确认/ });
  expect(status).toHaveValue("all");
});

it("uses month-wide pending counts before applying other filters", async () => {
  vi.mocked(api.list).mockImplementation(async (filters) =>
    filters.provider === "all" ? listFor([bill]) : listFor([]),
  );
  const router = open("/bills?period=10&provider=wechat");
  await waitFor(() =>
    expect(router.state.location.search).toBe(
      "?status=pending&period=10&provider=wechat",
    ),
  );
  await waitFor(() =>
    expect(screen.getByLabelText("核对状态筛选")).toHaveValue("pending"),
  );
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      status: "pending",
      provider: "wechat",
      period: "10",
    }),
  );
});

it.each([
  { status: "all", page: 1, afterPage: 1, openedBill: false },
  { status: "pending", page: 1, afterPage: 1, openedBill: false },
  { status: "pending", page: 1, afterPage: 1, openedBill: true },
  { status: "pending", page: 2, afterPage: 1, openedBill: false },
])(
  "returns to the top after confirming the displayed page (%j)",
  async ({ status, page, afterPage, openedBill }) => {
    const user = userEvent.setup();
    const shown = listFor([bill]);
    shown.items[0]!.bulk_confirmable = true;
    let confirmed = false;
    vi.mocked(api.list).mockImplementation(async (filters) => ({
      ...(confirmed
        ? listFor([{ ...bill, id: "remaining", description: "虚构剩余账单" }])
        : shown),
      page: filters.page,
      total: confirmed ? 1 : 51,
    }));
    vi.spyOn(api, "confirmPage").mockImplementation(async () => {
      confirmed = true;
      return { confirmed: 1, skipped: 0 };
    });
    const router = open(`/bills?status=${status}&period=11&page=${page}`);
    await screen.findByLabelText("消费标题");
    if (openedBill) {
      await user.click(screen.getByRole("row", { name: /虚构演出/ }));
      await screen.findByLabelText("消费标题");
      expect(router.state.location.search).toContain("bill=fictional-first");
    }
    const scroller = screen.getByRole("region", { name: "滚动账单记录" });
    scroller.scrollTop = 1200;
    fireEvent.scroll(scroller);
    await user.click(screen.getByRole("button", { name: "确认本页（1 笔）" }));
    await screen.findByText("已确认 1 笔。");
    expect(
      screen.getByRole("row", { name: /虚构剩余账单/ }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("支付日期范围")).toHaveValue("11");
    expect(screen.getByLabelText("核对状态筛选")).toHaveValue(status);
    expect(screen.getByLabelText("跳转页码")).toHaveValue(afterPage);
    expect(scroller.scrollTop).toBe(0);
    if (openedBill || page !== afterPage) {
      expect(router.state.location.state?.resetScroll).toContain("bills");
    }
  },
);

it("records status changes, omits the default and restores paging and scroll on back", async () => {
  const user = userEvent.setup();
  const router = open("/bills?provider=wechat&category=unclassified&page=2");
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 360;
  fireEvent.scroll(scroller);
  await user.selectOptions(screen.getByLabelText("核对状态筛选"), "confirmed");
  await screen.findByLabelText("消费标题");
  expect(router.state.location.search).toBe(
    "?status=confirmed&provider=wechat&category=unclassified",
  );
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      status: "confirmed",
      provider: "wechat",
      category: "unclassified",
      page: 1,
    }),
  );
  expect(scroller.scrollTop).toBe(0);
  await user.selectOptions(screen.getByLabelText("核对状态筛选"), "all");
  await screen.findByLabelText("消费标题");
  expect(router.state.location.search).toBe(
    "?provider=wechat&category=unclassified",
  );
  await act(async () => {
    await router.navigate(-1);
  });
  await screen.findByLabelText("消费标题");
  expect(screen.getByLabelText("核对状态筛选")).toHaveValue("confirmed");
  await act(async () => {
    await router.navigate(-1);
  });
  await screen.findByLabelText("消费标题");
  expect(screen.getByLabelText("核对状态筛选")).toHaveValue("all");
  expect(screen.getByLabelText("跳转页码")).toHaveValue(2);
  expect(scroller.scrollTop).toBe(360);
  await act(async () => {
    await router.navigate(1);
  });
  await screen.findByLabelText("消费标题");
  expect(screen.getByLabelText("核对状态筛选")).toHaveValue("confirmed");
  expect(screen.getByLabelText("跳转页码")).toHaveValue(1);
});

it("omits amount and first-page defaults again when returning to them", async () => {
  const user = userEvent.setup();
  const router = open("/categories/culture?sort=amount&page=1");
  await screen.findByRole("row", { name: /虚构消费0，/ });
  expect(router.state.location.search).toBe("");
  await user.selectOptions(screen.getByLabelText("消费明细排序"), "date");
  expect(router.state.location.search).toBe("?sort=date");
  await user.selectOptions(screen.getByLabelText("消费明细排序"), "amount");
  expect(router.state.location.search).toBe("");
  await user.click(screen.getByRole("button", { name: "消费明细下一页" }));
  expect(router.state.location.search).toBe("?page=2");
  await user.click(screen.getByRole("button", { name: "消费明细上一页" }));
  expect(router.state.location.search).toBe("");
});

it("protects category edits when browser back would leave the category", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const router = open("/categories");
  await user.click(
    await screen.findByRole("button", { name: "查看文化休闲消费" }),
  );
  await screen.findByRole("row", { name: /虚构消费0，/ });
  await user.click(screen.getByRole("button", { name: "编辑文化休闲" }));
  await user.type(screen.getByLabelText("分类名称"), "未保存");
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(router.state.location.pathname).toBe("/categories/culture");
  expect(screen.getByLabelText("分类名称")).toHaveValue("文化休闲未保存");
  confirm.mockReturnValue(true);
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.pathname).toBe("/categories");
});

it("opens a bill deep link outside the visible list page and preserves its background URL", async () => {
  const router = open("/bills?provider=wechat&page=2&bill=outside-page");
  await screen.findByLabelText("消费标题");
  expect(api.detail).toHaveBeenCalledWith("outside-page");
  expect(router.state.location.search).toBe(
    "?provider=wechat&page=2&bill=outside-page",
  );
  expect(screen.getByLabelText("跳转页码")).toHaveValue(2);
});

it("refreshes update history without adding a navigation entry", async () => {
  const user = userEvent.setup();
  const router = open("/update-history");
  await waitFor(() => expect(api.history).toHaveBeenCalledTimes(1));
  const key = router.state.location.key;
  await user.click(screen.getByRole("button", { name: /刷新/ }));
  await waitFor(() => expect(api.history).toHaveBeenCalledTimes(2));
  expect(router.state.location.key).toBe(key);
});

const billHistoryEntry: HistoryEntry = {
  id: 20,
  entity_id: "record-0",
  entity_table: "bills",
  operation: "update",
  reason: "本人在界面确认账单",
  created_at: "2026-12-05T03:00:00Z",
  actor_type: "user",
  before: { category_path: null },
  after: { description: "虚构已确认账单", category_path: "文化休闲" },
  bill_id: "record-0",
  bill_title: "虚构已确认账单",
  can_open_bill: true,
};

it("opens the saved bill from a history card and records a correction on the same tab", async () => {
  const user = userEvent.setup();
  vi.mocked(api.history).mockResolvedValue({
    items: [billHistoryEntry],
    next_before: null,
  });
  const update = vi.spyOn(api, "update").mockImplementation(async () => {
    vi.mocked(api.history).mockResolvedValue({
      items: [
        { ...billHistoryEntry, id: 21, reason: "更正消费分类" },
        billHistoryEntry,
      ],
      next_before: null,
    });
    return detailFor({ ...bill, id: "record-0", revision: 2 });
  });
  const router = open("/update-history");
  await user.click(
    await screen.findByRole("button", { name: "查看账单：虚构已确认账单" }),
  );
  expect(router.state.location.search).toBe("?bill=record-0");
  const panel = within(
    await screen.findByRole("complementary", { name: "逐笔核对" }),
  );
  expect(panel.getByLabelText("消费大类")).toHaveValue("culture");
  await user.selectOptions(panel.getByLabelText("消费大类"), "sport");
  await user.click(panel.getByRole("button", { name: "保存修改" }));
  expect(update).toHaveBeenCalledExactlyOnceWith(
    "record-0",
    expect.objectContaining({
      category_id: "sport",
      confirm: false,
      revision: 1,
    }),
    "fictional-token",
  );
  expect(await screen.findByText("更正消费分类")).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/update-history");
  expect(router.state.location.search).toBe("");
  expect(screen.queryByLabelText("消费标题")).toBeNull();
});

it("loads earlier cards and opens one after a non-bill update", async () => {
  const user = userEvent.setup();
  vi.mocked(api.history)
    .mockResolvedValueOnce({
      items: [
        {
          ...billHistoryEntry,
          entity_table: "categories",
          bill_id: null,
          bill_title: null,
          can_open_bill: false,
          reason: "添加虚构分类",
          after: { name: "虚构分类" },
        },
      ],
      next_before: 20,
    })
    .mockResolvedValueOnce({
      items: [{ ...billHistoryEntry, id: 19, entity_table: "review_items" }],
      next_before: null,
    });
  const router = open("/update-history");
  expect(await screen.findByText("添加虚构分类")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /查看账单/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "加载更早记录" }));
  expect(api.history).toHaveBeenLastCalledWith(20);
  await user.click(
    await screen.findByRole("button", { name: "查看账单：虚构已确认账单" }),
  );
  await screen.findByLabelText("消费标题");
  await act(() => router.navigate(-1));
  expect(screen.queryByLabelText("消费标题")).toBeNull();
  expect(screen.getByText("添加虚构分类")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "查看账单：虚构已确认账单" }),
  ).toBeInTheDocument();
});

it("blocks browser back while saving, then closes via the original history entry", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm");
  let complete!: (value: ReturnType<typeof detailFor>) => void;
  vi.spyOn(api, "update").mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const router = open("/categories/culture");
  await user.click(await screen.findByRole("row", { name: /虚构消费0，/ }));
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "补充备注",
  );
  const editedURL = router.state.location.search;
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  await act(async () => {
    await router.navigate(-1);
  });
  expect(router.state.location.search).toBe(editedURL);
  expect(confirm).not.toHaveBeenCalled();
  await act(async () => {
    complete(detailFor({ ...bill, id: "record-0", revision: 2 }));
  });
  await waitFor(() => expect(screen.queryByLabelText("消费标题")).toBeNull());
  expect(router.state.location.search).toBe("");
  expect(router.state.historyAction).toBe("POP");
});

it.each([
  "/overview?month=2026-09&category=culture",
  "/overview?year=2026&category=culture",
  "/categories/culture?page=2",
])(
  "dismisses a clean popup without changing the background view or scroll (%s)",
  async (path) => {
    const user = userEvent.setup();
    const router = open(path);
    await screen.findByRole("region", { name: "滚动消费明细" });
    const scroller = screen.getByRole("region", { name: "滚动消费明细" });
    scroller.scrollTop = 320;
    fireEvent.scroll(scroller);
    await user.click(screen.getAllByRole("row")[1]!);
    await screen.findByLabelText("消费标题");
    expect(new URLSearchParams(router.state.location.search).has("bill")).toBe(
      true,
    );
    await user.click(screen.getByRole("button", { name: "关闭账单弹窗" }));
    await waitFor(() => expect(screen.queryByLabelText("消费标题")).toBeNull());
    expect(router.state.location.pathname + router.state.location.search).toBe(
      path,
    );
    expect(router.state.historyAction).toBe("POP");
    await waitFor(() => expect(scroller.scrollTop).toBe(320));
    expect(api.history).not.toHaveBeenCalled();
  },
);

it("does not dismiss the popup when clicking its form or opening a category dialog", async () => {
  const user = userEvent.setup();
  const router = open("/overview?year=2026&category=culture");
  await user.click(await screen.findByRole("row", { name: /虚构秋日演出/ }));
  await user.click(await screen.findByLabelText("消费标题"));
  const before = router.state.location.search;
  expect(screen.getByLabelText("消费标题")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /新分类/ }));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "关闭账单弹窗" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "关闭账单弹窗" }));
  expect(router.state.location.search).toBe(before);
  expect(screen.getByLabelText("消费标题")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(screen.getByRole("button", { name: "关闭账单弹窗" })).toBeEnabled();
});

it("asks before discarding edits on an outside click and keeps the draft when declined", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const router = open("/categories/culture");
  await user.click(await screen.findByRole("row", { name: /虚构消费0，/ }));
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "不可丢失的草稿",
  );
  const before = router.state.location.search;
  await user.click(screen.getByRole("button", { name: "关闭账单弹窗" }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText("给这笔记录留个备注")).toHaveValue(
    "不可丢失的草稿",
  );
  expect(router.state.location.search).toBe(before);
  confirm.mockReturnValue(true);
  await user.click(screen.getByRole("button", { name: "关闭账单弹窗" }));
  await waitFor(() => expect(screen.queryByLabelText("消费标题")).toBeNull());
  expect(router.state.location.search).toBe("");
});

it("ignores outside clicks while a bill save is pending", async () => {
  const user = userEvent.setup();
  let finish!: (result: ReturnType<typeof detailFor>) => void;
  vi.spyOn(api, "update").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const router = open("/categories/culture");
  await user.click(await screen.findByRole("row", { name: /虚构消费0，/ }));
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "补充备注",
  );
  const before = router.state.location.search;
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  const outside = screen.getByRole("button", { name: "关闭账单弹窗" });
  expect(outside).toBeDisabled();
  await user.click(outside);
  expect(router.state.location.search).toBe(before);
  expect(screen.getByLabelText("消费标题")).toBeInTheDocument();
  await act(async () => {
    finish(detailFor({ ...bill, id: "record-0", revision: 2 }));
  });
  await waitFor(() => expect(screen.queryByLabelText("消费标题")).toBeNull());
});

it("dismisses a directly opened bill by replacing its URL instead of leaving the app", async () => {
  const user = userEvent.setup();
  const router = open("/overview?year=2026&bill=fictional-culture");
  await screen.findByLabelText("消费标题");
  await user.click(screen.getByRole("button", { name: "关闭账单弹窗" }));
  await waitFor(() => expect(screen.queryByLabelText("消费标题")).toBeNull());
  expect(router.state.location.pathname + router.state.location.search).toBe(
    "/overview?year=2026",
  );
  expect(router.state.historyAction).toBe("REPLACE");
});

it("can close while loading and ignores the detail response that arrives afterward", async () => {
  const user = userEvent.setup();
  let finish!: (result: ReturnType<typeof detailFor>) => void;
  vi.mocked(api.detail).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const router = open("/categories/culture");
  await user.click(await screen.findByRole("row", { name: /虚构消费0，/ }));
  expect(
    await screen.findByRole("heading", { name: "正在读取消费…" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "关闭账单弹窗" }));
  await act(async () => {
    finish(detailFor({ ...bill, id: "record-0" }));
  });
  expect(screen.queryByLabelText("消费标题")).toBeNull();
  expect(screen.queryByRole("button", { name: "关闭账单弹窗" })).toBeNull();
  expect(router.state.location.pathname + router.state.location.search).toBe(
    "/categories/culture",
  );
});

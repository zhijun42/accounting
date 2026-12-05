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
import { TestApp as AccountingApp } from "./renderApp";
import { api } from "../api";
import type { BillList } from "../models";
import { bill, categories, detailFor, listFor } from "./fixtures";

function App() {
  return <AccountingApp initialView="bills" />;
}

beforeEach(() => {
  vi.spyOn(api, "session").mockResolvedValue({
    csrf_token: "fictional-token",
    database: "fictional.sqlite3",
  });
  vi.spyOn(api, "categories").mockResolvedValue({ categories });
  vi.spyOn(api, "list").mockResolvedValue(listFor());
  vi.spyOn(api, "detail").mockImplementation(async (id) =>
    detailFor(
      id === bill.id ? bill : { ...bill, id, description: "虚构第二笔" },
    ),
  );
});
it("prioritizes bill records without dashboard cards while keeping review controls", async () => {
  render(<App />);
  await screen.findByLabelText("交易类型");
  expect(
    screen.getByRole("heading", { level: 1, name: "账单核对" }),
  ).toBeInTheDocument();
  const records = screen.getByRole("region", { name: "滚动账单记录" });
  expect(records).toHaveAttribute("tabindex", "0");
  expect(records).toContainElement(screen.getByRole("table"));
  expect(screen.queryByText("当前范围的记录")).toBeNull();
  expect(screen.queryByText("等待你的核对")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  const period = screen.getByLabelText("支付日期范围");
  expect(period).toHaveValue("all");
  expect(within(period).queryByRole("option", { name: /4—9/ })).toBeNull();
  const navigation = within(screen.getByRole("navigation", { name: "主导航" }));
  expect(navigation.getAllByRole("button")).toHaveLength(3);
  expect(navigation.queryByRole("button", { name: /分类管理/ })).toBeNull();
  expect(navigation.getByRole("button", { name: "账单核对" })).toHaveClass(
    "active",
  );
  for (const name of ["全部记录", "AI已检查待核对", "AI未检查待核对", "已确认"])
    expect(navigation.queryByRole("button", { name })).toBeNull();
  expect(screen.getByRole("button", { name: "下一页" })).toBeInTheDocument();
  expect(
    screen.getByRole("complementary", { name: "逐笔核对" }),
  ).toBeInTheDocument();
});
it("reloads only the selected bill and protects an unsaved draft", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App />);
  const title = await screen.findByLabelText("消费标题");
  await user.clear(title);
  await user.type(title, "未保存的标题");
  const refresh = screen.getByRole("button", { name: "重新加载这笔记录" });
  vi.mocked(api.detail).mockClear();
  vi.mocked(api.list).mockClear();
  vi.mocked(api.categories).mockClear();
  vi.mocked(api.session).mockClear();
  await user.click(refresh);
  expect(api.detail).not.toHaveBeenCalled();
  expect(title).toHaveValue("未保存的标题");

  confirm.mockReturnValue(true);
  vi.mocked(api.detail).mockResolvedValueOnce(
    detailFor({ ...bill, description: "最新的账单标题", revision: 2 }),
  );
  await user.click(refresh);
  expect(await screen.findByLabelText("消费标题")).toHaveValue(
    "最新的账单标题",
  );
  expect(api.detail).toHaveBeenCalledExactlyOnceWith(bill.id);
  expect(api.list).not.toHaveBeenCalled();
  expect(api.categories).not.toHaveBeenCalled();
  expect(api.session).not.toHaveBeenCalled();
});
it("manages unused categories without discarding a bill draft", async () => {
  const user = userEvent.setup();
  const donation = { ...categories[0]!, id: "donation", name: "公益捐赠" };
  const all = [...categories, donation];
  vi.mocked(api.categories).mockResolvedValue({ categories: all });
  vi.spyOn(api, "categoriesForManagement")
    .mockResolvedValueOnce({
      categories: all,
      usage: { culture: 4, sport: 2, climbing: 2, donation: 0 },
    })
    .mockResolvedValue({
      categories,
      usage: { culture: 4, sport: 2, climbing: 2 },
    });
  vi.spyOn(api, "categoryDetail").mockResolvedValue({
    category: donation,
    bill_count: 0,
    archived_bill_count: 0,
    child_count: 0,
    delete_token: "a".repeat(64),
  });
  vi.spyOn(api, "deleteCategory").mockResolvedValue({ categories });
  const confirm = vi.spyOn(window, "confirm");
  render(<App />);
  await user.selectOptions(
    await screen.findByLabelText("交易类型"),
    "expense:outflow",
  );
  await user.selectOptions(screen.getByLabelText("消费大类"), donation.id);
  const notes = screen.getByLabelText("给这笔记录留个备注");
  await user.type(notes, "保留的账单草稿");
  await user.click(screen.getByRole("button", { name: /^管理分类$/ }));
  const manager = screen.getByRole("dialog", { name: "管理分类" });
  await within(manager).findByRole("button", { name: "删除公益捐赠" });
  expect(
    within(manager).getByRole("button", { name: "编辑攀岩" }),
  ).toBeInTheDocument();
  const search = within(manager).getByLabelText("搜索分类");
  await user.type(search, "攀岩");
  expect(
    within(manager).getByRole("button", { name: "编辑攀岩" }),
  ).toBeInTheDocument();
  expect(
    within(manager).queryByRole("button", { name: "删除公益捐赠" }),
  ).toBeNull();
  await user.clear(search);
  await user.click(
    within(manager).getByRole("checkbox", { name: "仅显示从未使用" }),
  );
  expect(
    within(manager).queryByRole("button", { name: "编辑攀岩" }),
  ).toBeNull();
  await user.click(
    within(manager).getByRole("button", { name: "删除公益捐赠" }),
  );
  await user.click(await screen.findByRole("button", { name: "确认删除分类" }));
  await user.click(await screen.findByRole("button", { name: "完成" }));
  expect(api.deleteCategory).toHaveBeenCalledWith(
    "donation",
    "a".repeat(64),
    "",
    "fictional-token",
  );
  expect(notes).toHaveValue("保留的账单草稿");
  expect(screen.getByLabelText("消费大类")).toHaveValue("");
  expect(
    screen.getByText("原分类已删除，请重新选择消费分类。"),
  ).toBeInTheDocument();
  expect(confirm).not.toHaveBeenCalled();
});

it("opens the shared category editor from bill management for renaming, adding and deleting children", async () => {
  const user = userEvent.setup();
  const renamed = { ...categories[1]!, name: "户外活动", revision: 2 };
  const climbing = { ...categories[2]!, parent_name: renamed.name };
  const swimming = { ...climbing, id: "swimming", name: "游泳" };
  const management = vi
    .spyOn(api, "categoriesForManagement")
    .mockResolvedValue({
      categories,
      usage: { culture: 1, sport: 0, climbing: 0 },
    });
  const update = vi.spyOn(api, "updateCategory").mockResolvedValue({
    id: renamed.id,
    categories: [categories[0]!, renamed, climbing],
  });
  const create = vi.spyOn(api, "createCategory").mockResolvedValue({
    id: swimming.id,
    categories: [categories[0]!, renamed, climbing, swimming],
  });
  const preview = vi.spyOn(api, "categoryDetail").mockResolvedValue({
    category: climbing,
    bill_count: 0,
    archived_bill_count: 0,
    child_count: 0,
    delete_token: "b".repeat(64),
  });
  const remove = vi.spyOn(api, "deleteCategory").mockResolvedValue({
    categories: [categories[0]!, renamed, swimming],
  });

  render(<App />);
  const notes = await screen.findByLabelText("给这笔记录留个备注");
  await user.type(notes, "保留草稿");
  await user.click(screen.getByRole("button", { name: /^管理分类$/ }));
  await user.click(await screen.findByRole("button", { name: "编辑运动户外" }));
  expect(
    screen.getByRole("dialog", { name: "编辑分类 · 运动户外" }),
  ).toHaveTextContent("涵盖所有月份和年份");
  expect(screen.queryByLabelText("所属大类")).toBeNull();
  expect(
    screen.getByRole("button", { name: "编辑小类攀岩" }),
  ).toBeInTheDocument();
  await user.clear(screen.getByLabelText("分类名称"));
  await user.type(screen.getByLabelText("分类名称"), renamed.name);
  management.mockResolvedValue({
    categories: [categories[0]!, renamed, climbing],
    usage: { culture: 1, sport: 0, climbing: 0 },
  });
  await user.click(screen.getByRole("button", { name: "保存分类" }));
  expect(update).toHaveBeenCalledWith(
    "sport",
    renamed.name,
    "",
    1,
    "fictional-token",
  );

  await user.click(await screen.findByRole("button", { name: "编辑户外活动" }));
  await user.click(screen.getByRole("button", { name: /添加小类/ }));
  expect(screen.getByLabelText("所属大类")).toHaveValue("sport");
  await user.type(screen.getByLabelText("分类名称"), swimming.name);
  management.mockResolvedValue({
    categories: [categories[0]!, renamed, climbing, swimming],
    usage: { culture: 1, sport: 0, climbing: 0, swimming: 0 },
  });
  await user.click(screen.getByRole("button", { name: "添加分类" }));
  expect(create).toHaveBeenCalledWith(
    swimming.name,
    "sport",
    "fictional-token",
  );

  await user.click(await screen.findByRole("button", { name: "编辑户外活动" }));
  expect(
    screen.getByRole("button", { name: "编辑小类游泳" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "删除小类攀岩" }));
  expect(
    await screen.findByRole("dialog", { name: "删除「攀岩」？" }),
  ).toBeInTheDocument();
  expect(preview).toHaveBeenCalledWith("climbing");
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(
    screen.getByRole("dialog", { name: "编辑分类 · 户外活动" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "删除小类攀岩" }));
  management.mockResolvedValue({
    categories: [categories[0]!, renamed, swimming],
    usage: { culture: 1, sport: 0, swimming: 0 },
  });
  await user.click(await screen.findByRole("button", { name: "确认删除分类" }));
  expect(remove).toHaveBeenCalledWith(
    "climbing",
    "b".repeat(64),
    "",
    "fictional-token",
  );
  const manager = await screen.findByRole("dialog", { name: "管理分类" });
  await within(manager).findByRole("button", { name: "编辑游泳" });
  expect(
    within(manager).queryByRole("button", { name: "编辑攀岩" }),
  ).toBeNull();
  await user.click(within(manager).getByRole("button", { name: "完成" }));
  expect(notes).toHaveValue("保留草稿");
});

it("keeps the bill draft and uses its new revision after a category migration", async () => {
  const user = userEvent.setup();
  const classified = {
    ...bill,
    kind: "expense" as const,
    category_id: "culture",
  };
  const migrated = { ...classified, category_id: "sport", revision: 2 };
  const remaining = categories.filter((category) => category.id !== "culture");
  vi.mocked(api.detail)
    .mockResolvedValueOnce(detailFor(classified))
    .mockResolvedValue(detailFor(migrated));
  vi.spyOn(api, "categoriesForManagement")
    .mockResolvedValueOnce({
      categories,
      usage: { culture: 1, sport: 0, climbing: 0 },
    })
    .mockResolvedValue({
      categories: remaining,
      usage: { sport: 1, climbing: 0 },
    });
  vi.spyOn(api, "categoryDetail").mockResolvedValue({
    category: categories[0]!,
    bill_count: 1,
    archived_bill_count: 0,
    child_count: 0,
    delete_token: "a".repeat(64),
  });
  vi.spyOn(api, "deleteCategory").mockResolvedValue({ categories: remaining });
  const save = vi
    .spyOn(api, "update")
    .mockResolvedValue(detailFor({ ...migrated, revision: 3 }));
  render(<App />);
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "迁移后也保留",
  );
  await user.click(screen.getByRole("button", { name: /^管理分类$/ }));
  await user.click(await screen.findByRole("button", { name: "删除文化休闲" }));
  await user.selectOptions(
    await screen.findByLabelText("将关联账单迁移到"),
    "sport",
  );
  await user.click(screen.getByRole("button", { name: "确认删除分类" }));
  await user.click(await screen.findByRole("button", { name: "完成" }));
  expect(screen.getByLabelText("给这笔记录留个备注")).toHaveValue(
    "迁移后也保留",
  );
  await user.selectOptions(screen.getByLabelText("消费大类"), "sport");
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  expect(save).toHaveBeenCalledWith(
    bill.id,
    expect.objectContaining({
      revision: 2,
      category_id: "sport",
      notes: "迁移后也保留",
    }),
    "fictional-token",
  );
});

it("omits income from list filters but permits identifying it in the editor", async () => {
  render(<App />);
  await screen.findByLabelText("消费标题");
  expect(screen.getByLabelText("资金性质筛选")).not.toHaveTextContent("收入");
  expect(screen.getByLabelText("资金性质筛选")).not.toHaveTextContent(
    "内部转账",
  );
  expect(screen.getByLabelText("交易类型")).toHaveTextContent(
    "收入（保存后隐藏）",
  );
  expect(screen.getByLabelText("交易类型")).toHaveTextContent(
    "内部转入（保存后隐藏）",
  );
});
it("skips the save request and clears the dirty marker when Enter has no changes", async () => {
  const user = userEvent.setup();
  const update = vi.spyOn(api, "update");
  render(<App />);
  const title = await screen.findByLabelText("消费标题");
  await user.click(title);
  await user.keyboard("{Enter}");
  await user.type(title, " {Enter}");
  expect(update).not.toHaveBeenCalled();
  expect(api.list).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("未保存修改")).toBeNull();
  expect(screen.queryByText("修改已保存，并记入本地审计历史。")).toBeNull();
  expect(title).toHaveFocus();
});
it.each(["income", "internal_transfer"] as const)(
  "moves to a remaining bill after saving hidden %s without reporting a failed save",
  async (kind) => {
    const user = userEvent.setup();
    vi.spyOn(api, "update").mockImplementation(async () => {
      vi.mocked(api.list).mockResolvedValue(
        listFor([{ ...bill, id: "remaining", description: "虚构剩余消费" }]),
      );
      return detailFor({
        ...bill,
        revision: 2,
        kind,
        direction: "inflow",
      });
    });
    render(<App />);
    await screen.findByLabelText("消费标题");
    await user.selectOptions(
      screen.getByLabelText("交易类型"),
      `${kind}:inflow`,
    );
    await user.click(screen.getByRole("button", { name: "保存修改" }));
    expect(api.update).toHaveBeenCalledWith(
      bill.id,
      expect.objectContaining({ kind, direction: "inflow" }),
      "fictional-token",
    );
    expect(
      await screen.findByRole("row", { name: /虚构剩余消费/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: /虚构演出/ })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("修改已保存");
    expect(screen.queryByRole("alert")).toBeNull();
  },
);
it("keeps paging through bills in the records-first layout", async () => {
  const user = userEvent.setup();
  vi.mocked(api.list).mockImplementation(async (filters) => ({
    ...listFor(
      filters.page === 1
        ? [bill]
        : [{ ...bill, id: "page-two", description: "虚构下一页" }],
    ),
    page: filters.page,
    total: 51,
  }));
  render(<App />);
  await screen.findByLabelText("交易类型");
  await user.click(screen.getByRole("button", { name: "下一页" }));
  expect(
    await screen.findByRole("row", { name: /虚构下一页/ }),
  ).toBeInTheDocument();
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 2 }),
  );
  expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "上一页" }));
  await waitFor(() =>
    expect(api.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1 }),
    ),
  );
});
it("confirms the displayed page and reloads the same pending filter from the top", async () => {
  const user = userEvent.setup();
  const ready = {
    ...bill,
    kind: "expense" as const,
    category_id: "culture",
    ai_reviewed: true,
  };
  const unresolved = { ...bill, id: "needs-review", description: "虚构分摊" };
  const displayed = listFor([ready, unresolved]);
  displayed.items[0]!.bulk_confirmable = true;
  vi.mocked(api.list).mockResolvedValue(displayed);
  const confirmPage = vi
    .spyOn(api, "confirmPage")
    .mockImplementation(async () => {
      vi.mocked(api.list).mockResolvedValue(listFor([unresolved]));
      return { confirmed: 1, skipped: 1 };
    });
  render(<App />);
  await screen.findByLabelText("消费标题");
  await user.selectOptions(screen.getByLabelText("支付日期范围"), "11");
  await screen.findByLabelText("消费标题");
  await user.selectOptions(
    screen.getByLabelText("核对状态筛选"),
    "ai_reviewed_pending",
  );
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 500;
  fireEvent.scroll(scroller);
  await user.click(screen.getByRole("button", { name: "确认本页（1 笔）" }));
  expect(confirmPage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      status: "ai_reviewed_pending",
      period: "11",
      page: 1,
    }),
    displayed.items,
    "fictional-token",
  );
  expect(
    await screen.findByText("已确认 1 笔，另有 1 笔需逐笔核对。"),
  ).toBeInTheDocument();
  expect(screen.getByRole("row", { name: /虚构分摊/ })).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "确认本页（0 笔）" }),
  ).toBeDisabled();
  expect(scroller.scrollTop).toBe(0);
});

it("asks the user to finish an unsaved draft before confirming the page", async () => {
  const user = userEvent.setup();
  const displayed = listFor([bill]);
  displayed.items[0]!.bulk_confirmable = true;
  vi.mocked(api.list).mockResolvedValue(displayed);
  const confirmPage = vi.spyOn(api, "confirmPage");
  render(<App />);
  const notes = await screen.findByLabelText("给这笔记录留个备注");
  await user.type(notes, "未保存");
  await user.click(screen.getByRole("button", { name: "确认本页（1 笔）" }));
  expect(confirmPage).not.toHaveBeenCalled();
  expect(notes).toHaveValue("未保存");
  expect(screen.getByRole("status")).toHaveTextContent("请先保存或关闭");
});
it("jumps directly to a page using Enter, preserving filters and resetting scroll", async () => {
  const user = userEvent.setup();
  vi.mocked(api.list).mockImplementation(async (filters) => ({
    ...listFor([{ ...bill, description: `虚构第${filters.page}页` }]),
    page: filters.page,
    total: 501,
  }));
  render(<App />);
  await screen.findByLabelText("消费标题");
  await user.selectOptions(screen.getByLabelText("来源平台"), "wechat");
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 500;
  fireEvent.scroll(scroller);
  const input = screen.getByRole("spinbutton", { name: "跳转页码" });
  await user.clear(input);
  await user.type(input, "8");
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("row", { name: /虚构第8页/ }),
  ).toBeInTheDocument();
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 8, provider: "wechat", period: "all" }),
  );
  expect(input).toHaveValue(8);
  expect(scroller.scrollTop).toBe(0);
  await user.click(screen.getByRole("button", { name: "下一页" }));
  expect(
    await screen.findByRole("row", { name: /虚构第9页/ }),
  ).toBeInTheDocument();
  expect(input).toHaveValue(9);
  await user.selectOptions(screen.getByLabelText("分类筛选"), "unclassified");
  expect(
    await screen.findByRole("row", { name: /虚构第1页/ }),
  ).toBeInTheDocument();
  expect(input).toHaveValue(1);
});
it("does not discard an unsaved bill when a page jump is declined", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  vi.mocked(api.list).mockResolvedValue({ ...listFor(), total: 501 });
  render(<App />);
  await user.type(await screen.findByLabelText("给这笔记录留个备注"), "未保存");
  const input = screen.getByRole("spinbutton", { name: "跳转页码" });
  await user.clear(input);
  await user.type(input, "8");
  await user.keyboard("{Enter}");
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(api.list).toHaveBeenCalledTimes(1);
  expect(input).toHaveValue(1);
  expect(screen.getByLabelText("给这笔记录留个备注")).toHaveValue("未保存");
});
it("filters reviewed and unreviewed pending bills from one navigation entry", async () => {
  const user = userEvent.setup();
  const checked = { ...bill, ai_reviewed: true };
  const unchecked = {
    ...bill,
    id: "fictional-unchecked",
    description: "虚构未检查",
  };
  const full = listFor([checked, unchecked]);
  vi.mocked(api.list).mockImplementation(async (filters) => {
    const items =
      filters.status === "ai_reviewed_pending"
        ? [checked]
        : filters.status === "ai_unreviewed_pending"
          ? [unchecked]
          : [checked, unchecked];
    return { ...full, items: listFor(items).items, total: items.length };
  });
  vi.mocked(api.detail).mockImplementation(async (id) =>
    detailFor(id === checked.id ? checked : unchecked),
  );
  render(<App />);
  await screen.findByLabelText("交易类型");
  const statusFilter = screen.getByLabelText("核对状态筛选");
  expect(
    within(statusFilter).getByRole("option", { name: "AI已检查待核对" }),
  ).toBeInTheDocument();
  expect(
    within(statusFilter).getByRole("option", { name: "AI未检查待核对" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "账单核对" })).toHaveTextContent(
    "2",
  );
  await user.selectOptions(statusFilter, "ai_reviewed_pending");
  await waitFor(() =>
    expect(screen.queryByRole("row", { name: /虚构未检查/ })).toBeNull(),
  );
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ status: "ai_reviewed_pending", page: 1 }),
  );
  expect(
    screen.getByRole("complementary", { name: "逐笔核对" }),
  ).toHaveTextContent("AI已检查待核对");
  await user.selectOptions(statusFilter, "ai_unreviewed_pending");
  expect(
    await screen.findByRole("row", { name: /虚构未检查/ }),
  ).toHaveTextContent("AI未检查待核对");
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ status: "ai_unreviewed_pending", page: 1 }),
  );
});
it("keeps unsaved edits when switching AI review status is declined", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App />);
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "不要丢弃",
  );
  await user.selectOptions(
    screen.getByLabelText("核对状态筛选"),
    "ai_reviewed_pending",
  );
  expect(confirm).toHaveBeenCalled();
  expect(api.list).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText("核对状态筛选")).toHaveValue("all");
  expect(screen.getByLabelText("给这笔记录留个备注")).toHaveValue("不要丢弃");
});
it("combines category and AI review filters and resets pagination", async () => {
  const user = userEvent.setup();
  vi.mocked(api.list).mockImplementation(async (filters) => ({
    ...listFor(),
    page: filters.page,
    total: 101,
  }));
  render(<App />);
  await screen.findByLabelText("交易类型");
  await user.selectOptions(
    screen.getByLabelText("核对状态筛选"),
    "ai_reviewed_pending",
  );
  await screen.findByLabelText("消费标题");
  await user.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByLabelText("消费标题");
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 2 }),
  );
  await user.selectOptions(screen.getByLabelText("分类筛选"), "unclassified");
  await waitFor(() =>
    expect(api.list).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "ai_reviewed_pending",
        category: "unclassified",
        page: 1,
      }),
    ),
  );
  await screen.findByLabelText("消费标题");
  await user.selectOptions(screen.getByLabelText("来源平台"), "wechat");
  await waitFor(() =>
    expect(api.list).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: "wechat",
        category: "unclassified",
        status: "ai_reviewed_pending",
        page: 1,
      }),
    ),
  );
});
it("keeps a title draft when a category filter change is declined", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App />);
  const title = await screen.findByLabelText("消费标题");
  await user.clear(title);
  await user.type(title, "尚未保存的标题");
  await user.selectOptions(screen.getByLabelText("分类筛选"), "unclassified");
  expect(confirm).toHaveBeenCalled();
  expect(screen.getByLabelText("分类筛选")).toHaveValue("all");
  expect(title).toHaveValue("尚未保存的标题");
  expect(api.list).toHaveBeenCalledTimes(1);
});
it("refreshes the row and detail title after saving without confirming", async () => {
  const user = userEvent.setup();
  vi.mocked(api.list).mockResolvedValue(listFor([bill]));
  vi.spyOn(api, "update").mockImplementation(async (_id, payload) => {
    const renamed = { ...bill, description: payload.description, revision: 2 };
    vi.mocked(api.list).mockResolvedValue(listFor([renamed]));
    return detailFor(renamed);
  });
  render(<App />);
  const title = await screen.findByLabelText("消费标题");
  await user.clear(title);
  await user.type(title, "虚构新活动标题");
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  expect(
    await screen.findByRole("row", { name: /虚构新活动标题/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: "虚构新活动标题" }),
  ).toBeInTheDocument();
  expect(api.update).toHaveBeenCalledWith(
    bill.id,
    expect.objectContaining({ description: "虚构新活动标题", confirm: false }),
    "fictional-token",
  );
});
it.each([false, true])(
  "keeps records and scroll position during and after saving (confirm=%s)",
  async (confirm) => {
    const user = userEvent.setup();
    vi.spyOn(api, "update").mockResolvedValue(
      detailFor({ ...bill, revision: 2 }),
    );
    render(<App />);
    await screen.findByLabelText("消费标题");
    if (confirm) {
      await user.selectOptions(
        screen.getByLabelText("交易类型"),
        "expense:outflow",
      );
      await user.selectOptions(screen.getByLabelText("消费大类"), "culture");
    } else {
      await user.type(screen.getByLabelText("消费标题"), "新标题");
    }
    const scroller = screen.getByRole("region", { name: "滚动账单记录" });
    scroller.scrollTop = 640;
    fireEvent.scroll(scroller);
    let finish: (value: BillList) => void = () => {
      throw new Error("deferred not initialized");
    };
    const pending = new Promise<BillList>((resolve) => {
      finish = resolve;
    });
    vi.mocked(api.list).mockReturnValueOnce(pending);
    await user.click(
      screen.getByRole("button", {
        name: confirm ? "确认并下一笔 →" : "保存修改",
      }),
    );
    expect(screen.getByRole("region", { name: "账单列表" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByRole("row", { name: /虚构演出/ })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /虚构第二笔/ })).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(640);
    expect(screen.getByRole("row", { name: /虚构第二笔/ })).toHaveAttribute(
      "tabindex",
      "-1",
    );
    await user.click(screen.getByRole("row", { name: /虚构第二笔/ }));
    expect(api.detail).toHaveBeenCalledTimes(1);
    const remaining = {
      ...bill,
      id: "fictional-second",
      description: "虚构第二笔",
    };
    await act(async () => {
      finish(
        listFor(
          confirm
            ? [remaining]
            : [{ ...bill, description: "新标题" }, remaining],
        ),
      );
      await pending;
    });
    expect(screen.getByRole("region", { name: "滚动账单记录" })).toBe(scroller);
    expect(scroller.scrollTop).toBe(640);
    expect(screen.getByRole("region", { name: "账单列表" })).toHaveAttribute(
      "aria-busy",
      "false",
    );
  },
);
it("preserves scroll on refresh but resets it for changed filters and pages", async () => {
  const user = userEvent.setup();
  vi.mocked(api.list).mockImplementation(async (filters) => ({
    ...listFor(),
    page: filters.page,
    total: 101,
  }));
  render(<App />);
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 640;
  fireEvent.scroll(scroller);
  await user.click(screen.getByRole("button", { name: /刷新/ }));
  await screen.findByLabelText("消费标题");
  expect(scroller.scrollTop).toBe(640);
  await user.selectOptions(screen.getByLabelText("分类筛选"), "unclassified");
  await screen.findByLabelText("消费标题");
  expect(scroller.scrollTop).toBe(0);
  scroller.scrollTop = 320;
  fireEvent.scroll(scroller);
  await user.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByLabelText("消费标题");
  expect(scroller.scrollTop).toBe(0);
});
it("returns from refined searches to the original filters, page, selection and scroll", async () => {
  const user = userEvent.setup();
  vi.mocked(api.list).mockImplementation(async (filters) => ({
    ...listFor(
      filters.q
        ? [{ ...bill, id: "search-result", description: "虚构搜索结果" }]
        : [
            bill,
            { ...bill, id: "original-selection", description: "虚构原选中" },
          ],
    ),
    page: filters.page,
    total: filters.q ? 1 : 101,
  }));
  render(<App />);
  await screen.findByLabelText("消费标题");
  expect(screen.queryByRole("button", { name: /返回搜索前/ })).toBeNull();
  await user.selectOptions(
    screen.getByLabelText("核对状态筛选"),
    "ai_reviewed_pending",
  );
  await screen.findByLabelText("消费标题");
  await user.selectOptions(screen.getByLabelText("来源平台"), "wechat");
  await screen.findByLabelText("消费标题");
  await user.selectOptions(screen.getByLabelText("分类筛选"), "categorized");
  await screen.findByLabelText("消费标题");
  await user.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByLabelText("消费标题");
  await user.click(screen.getByRole("row", { name: /虚构原选中/ }));
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 640;
  fireEvent.scroll(scroller);
  const search = screen.getByRole("textbox", {
    name: "搜索商户、商品或交易号",
  });
  await user.type(search, "拓竹{Enter}");
  await screen.findByRole("row", { name: /虚构搜索结果/ });
  await screen.findByLabelText("消费标题");
  expect(scroller.scrollTop).toBe(0);
  await user.clear(search);
  await user.type(search, "iCloud{Enter}");
  await screen.findByLabelText("消费标题");
  await user.click(screen.getByRole("button", { name: /返回搜索前/ }));
  await screen.findByRole("row", { name: /虚构原选中/ });
  await screen.findByLabelText("消费标题");
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      status: "ai_reviewed_pending",
      provider: "wechat",
      category: "categorized",
      q: "",
      page: 2,
    }),
  );
  expect(screen.getByRole("row", { name: /虚构原选中/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(search).toHaveValue("");
  expect(screen.getByRole("spinbutton", { name: "跳转页码" })).toHaveValue(2);
  expect(scroller.scrollTop).toBe(640);
  expect(screen.queryByRole("button", { name: /返回搜索前/ })).toBeNull();
  scroller.scrollTop = 900;
  fireEvent.scroll(scroller);
  await user.click(screen.getByRole("button", { name: /刷新/ }));
  await screen.findByLabelText("消费标题");
  expect(scroller.scrollTop).toBe(900);
});
it("guards unsaved changes both when searching and when returning", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App />);
  await user.type(await screen.findByLabelText("消费标题"), "未保存");
  const search = screen.getByRole("textbox", {
    name: "搜索商户、商品或交易号",
  });
  await user.type(search, "拓竹{Enter}");
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(api.list).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: /返回搜索前/ })).toBeNull();
  confirm.mockReturnValue(true);
  await user.keyboard("{Enter}");
  await screen.findByLabelText("消费标题");
  await user.type(screen.getByLabelText("消费标题"), "新草稿");
  confirm.mockReturnValue(false);
  await user.click(screen.getByRole("button", { name: /返回搜索前/ }));
  expect(api.list).toHaveBeenCalledTimes(2);
  expect(search).toHaveValue("拓竹");
  expect(screen.getByLabelText("消费标题")).toHaveValue(
    bill.description + "新草稿",
  );
  confirm.mockReturnValue(true);
  await user.click(screen.getByRole("button", { name: /返回搜索前/ }));
  await screen.findByLabelText("消费标题");
  expect(api.list).toHaveBeenCalledTimes(3);
  expect(search).toHaveValue("");
});
it("keeps the search origin on failed return and restores it after retry", async () => {
  const user = userEvent.setup();
  render(<App />);
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 480;
  fireEvent.scroll(scroller);
  await user.type(
    screen.getByLabelText("搜索商户、商品或交易号"),
    "拓竹{Enter}",
  );
  await screen.findByLabelText("消费标题");
  vi.mocked(api.list).mockRejectedValueOnce(new Error("虚构连接失败"));
  await user.click(screen.getByRole("button", { name: /返回搜索前/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("虚构连接失败");
  await user.click(screen.getByRole("button", { name: /返回搜索前/ }));
  await screen.findByLabelText("消费标题");
  expect(scroller.scrollTop).toBe(480);
  expect(screen.queryByRole("button", { name: /返回搜索前/ })).toBeNull();
});
it("clamps an unavailable original page without restoring the old page's scroll", async () => {
  const user = userEvent.setup();
  vi.mocked(api.list).mockImplementation(async (filters) => ({
    ...listFor(),
    page: filters.page,
    total: 101,
  }));
  render(<App />);
  await screen.findByLabelText("消费标题");
  await user.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByLabelText("消费标题");
  const scroller = screen.getByRole("region", { name: "滚动账单记录" });
  scroller.scrollTop = 640;
  fireEvent.scroll(scroller);
  await user.type(
    screen.getByLabelText("搜索商户、商品或交易号"),
    "拓竹{Enter}",
  );
  await screen.findByLabelText("消费标题");
  vi.mocked(api.list).mockImplementation(async (filters) => ({
    ...listFor(),
    page: filters.page,
  }));
  await user.click(screen.getByRole("button", { name: /返回搜索前/ }));
  await screen.findByLabelText("消费标题");
  expect(api.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 1, q: "" }),
  );
  expect(screen.getByRole("spinbutton", { name: "跳转页码" })).toHaveValue(1);
  expect(scroller.scrollTop).toBe(0);
});
it("requires discard approval before changing filters or leaving a dirty bill", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App />);
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "尚未保存",
  );
  await user.selectOptions(screen.getByLabelText("来源平台"), "alipay");
  expect(confirm).toHaveBeenCalled();
  expect(screen.getByLabelText("来源平台")).toHaveValue("all");
  expect(screen.getByLabelText("给这笔记录留个备注")).toHaveValue("尚未保存");
  await user.click(screen.getByRole("button", { name: /修改记录/ }));
  expect(screen.getByLabelText("给这笔记录留个备注")).toHaveValue("尚未保存");
});
it("ignores an older list response when a newer filter finishes first", async () => {
  const user = userEvent.setup();
  render(<App />);
  await screen.findByLabelText("交易类型");
  let resolveOld: (value: BillList) => void = () => {
    throw new Error("deferred not initialized");
  };
  const old = new Promise<BillList>((resolve) => {
    resolveOld = resolve;
  });
  vi.mocked(api.list).mockImplementation((filters) =>
    filters.provider === "alipay"
      ? old
      : Promise.resolve(
          listFor([{ ...bill, id: "newer", description: "最新结果" }]),
        ),
  );
  await user.selectOptions(screen.getByLabelText("来源平台"), "alipay");
  await user.selectOptions(screen.getByLabelText("来源平台"), "wechat");
  expect(
    await screen.findByRole("row", { name: /最新结果/ }),
  ).toBeInTheDocument();
  await act(async () => {
    resolveOld(listFor([{ ...bill, description: "不应显示的旧结果" }]));
    await old;
  });
  expect(screen.getByLabelText("来源平台")).toHaveValue("wechat");
  expect(screen.queryByRole("row", { name: /不应显示的旧结果/ })).toBeNull();
});
it("confirms once and opens the next record without an unsaved warning", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm");
  vi.spyOn(api, "update").mockResolvedValue(
    detailFor({
      ...bill,
      revision: 2,
      kind: "expense",
      category_id: "culture",
      personal_base_cents: 1200,
      review_status: "user_confirmed",
      classification_locked: 1,
    }),
  );
  render(<App />);
  await screen.findByLabelText("交易类型");
  await user.selectOptions(
    screen.getByLabelText("交易类型"),
    "expense:outflow",
  );
  await user.selectOptions(screen.getByLabelText("消费大类"), "culture");
  await user.click(screen.getByRole("button", { name: "确认并下一笔 →" }));
  await waitFor(() =>
    expect(
      screen.getByRole("heading", { name: "虚构第二笔" }),
    ).toBeInTheDocument(),
  );
  expect(api.update).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("已确认");
});
it("retries initialization after a local service failure", async () => {
  vi.mocked(api.session).mockRejectedValueOnce(new Error("服务不可用"));
  const user = userEvent.setup();
  render(<App />);
  expect(await screen.findByRole("alert")).toHaveTextContent("服务不可用");
  await user.click(screen.getByRole("button", { name: /刷新/ }));
  expect(await screen.findByLabelText("交易类型")).toBeInTheDocument();
});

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
import type { CategorySpending } from "../models";
import { bill, categories, detailFor, listFor } from "./fixtures";
import { spendingRecord } from "./spendingFixtures";

beforeEach(() => {
  vi.spyOn(api, "session").mockResolvedValue({
    csrf_token: "fictional-token",
    database: "fictional.sqlite3",
  });
  vi.spyOn(api, "categories").mockResolvedValue({ categories });
  vi.spyOn(api, "list").mockResolvedValue(listFor());
  vi.spyOn(api, "categorySpending").mockImplementation(async (id) => ({
    category: categories.find((category) => category.id === id)!,
    records: [{ ...spendingRecord, id: bill.id }],
    total_cents: 32800,
  }));
  vi.spyOn(api, "detail").mockResolvedValue({
    ...detailFor({
      ...bill,
      kind: "expense",
      category_id: "culture",
      personal_base_cents: 1200,
      review_status: "user_confirmed",
      classification_locked: 1,
    }),
    review_items: [],
  });
  vi.spyOn(api, "categoryDetail").mockImplementation(async (id) => ({
    category: categories.find((category) => category.id === id)!,
    bill_count: 0,
    archived_bill_count: 0,
    child_count: id === "sport" ? 1 : 0,
    delete_token: "a".repeat(64),
  }));
});

it("defaults root and child expenses to highest amount first and still allows usage-date sorting", async () => {
  const user = userEvent.setup();
  vi.mocked(api.categorySpending).mockImplementation(async (id) => ({
    category: categories.find((item) => item.id === id)!,
    total_cents: 42800,
    records: [
      {
        ...spendingRecord,
        id: "older",
        description: "虚构较早消费",
        effective_usage_date: "2026-01-01",
      },
      {
        ...spendingRecord,
        id: "newer",
        description: "虚构较新消费",
        effective_usage_date: "2026-11-08",
        paid_at: "2026-06-01T00:00:00Z",
        personal_net_cents: 10000,
      },
    ],
  }));
  render(<App initialView="categories" />);
  await user.click(
    await screen.findByRole("button", { name: "查看文化休闲消费" }),
  );
  await screen.findByRole("row", { name: /虚构较新消费/ });
  let rows = screen.getAllByRole("row");
  expect(rows[1]).toHaveTextContent("虚构较早消费");
  expect(rows[2]).toHaveTextContent("虚构较新消费");
  expect(screen.getByLabelText("消费明细排序")).toHaveValue("amount");
  await user.selectOptions(screen.getByLabelText("消费明细排序"), "date");
  rows = screen.getAllByRole("row");
  expect(rows[1]).toHaveTextContent("虚构较新消费");
  expect(rows[2]).toHaveTextContent("虚构较早消费");
  expect(screen.getByLabelText("消费明细排序")).toHaveValue("date");
  expect(rows[1]).toHaveTextContent("2026-11-08 · 虚构剧院");
  expect(within(rows[1]!).getAllByRole("cell")[1]).toHaveTextContent("支付宝");
  await user.click(screen.getByRole("button", { name: /返回分类管理/ }));
  await user.click(screen.getByRole("button", { name: "查看攀岩消费" }));
  await waitFor(() =>
    expect(api.categorySpending).toHaveBeenLastCalledWith("climbing"),
  );
  expect(
    screen.getByRole("heading", { name: "运动户外 / 攀岩" }),
  ).toBeInTheDocument();
  await screen.findByRole("row", { name: /虚构较早消费/ });
  expect(screen.getByLabelText("消费明细排序")).toHaveValue("amount");
  expect(screen.getAllByRole("row")[1]).toHaveTextContent("虚构较早消费");
});

it("renames a category and updates its displayed name without changing bills", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "updateCategory").mockResolvedValue({
    id: "culture",
    categories: categories.map((item) =>
      item.id === "culture" ? { ...item, name: "文艺生活", revision: 2 } : item,
    ),
  });
  render(<App initialView="categories" />);
  await user.click(await screen.findByRole("button", { name: "编辑文化休闲" }));
  expect(screen.getByLabelText("所属大类")).toBeDisabled();
  await user.clear(screen.getByLabelText("分类名称"));
  await user.type(screen.getByLabelText("分类名称"), "文艺生活");
  await user.click(screen.getByRole("button", { name: "保存分类" }));
  expect(
    await screen.findByRole("button", { name: "查看文艺生活消费" }),
  ).toBeInTheDocument();
  expect(api.updateCategory).toHaveBeenCalledWith(
    "culture",
    "文艺生活",
    "",
    1,
    "fictional-token",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("edits a child name and its parent category", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "updateCategory").mockResolvedValue({
    id: "climbing",
    categories: categories.map((item) =>
      item.id === "climbing"
        ? {
            ...item,
            name: "户外体验",
            parent_id: "culture",
            parent_name: "文化休闲",
            revision: 2,
          }
        : item,
    ),
  });
  render(<App initialView="categories" />);
  await user.click(await screen.findByRole("button", { name: "编辑攀岩" }));
  await user.selectOptions(screen.getByLabelText("所属大类"), "culture");
  await user.clear(screen.getByLabelText("分类名称"));
  await user.type(screen.getByLabelText("分类名称"), "户外体验");
  await user.click(screen.getByRole("button", { name: "保存分类" }));
  await screen.findByRole("button", { name: "查看户外体验消费" });
  expect(api.updateCategory).toHaveBeenCalledWith(
    "climbing",
    "户外体验",
    "culture",
    1,
    "fictional-token",
  );
});

it("requires a migration category before deleting a used root and excludes its children as targets", async () => {
  const user = userEvent.setup();
  vi.mocked(api.categoryDetail).mockResolvedValue({
    category: categories[1]!,
    bill_count: 2,
    archived_bill_count: 1,
    child_count: 1,
    delete_token: "b".repeat(64),
  });
  vi.spyOn(api, "deleteCategory").mockResolvedValue({
    categories: [categories[0]!],
  });
  render(<App initialView="categories" />);
  await user.click(await screen.findByRole("button", { name: "删除运动户外" }));
  const dialog = await screen.findByRole("dialog");
  await screen.findByLabelText("将关联账单迁移到");
  expect(dialog).toHaveTextContent("将同时删除其下 1 个小类");
  expect(dialog).toHaveTextContent("含 1 条归档账单");
  expect(screen.getByRole("button", { name: "确认删除分类" })).toBeDisabled();
  expect(within(dialog).queryByRole("option", { name: /攀岩/ })).toBeNull();
  await user.selectOptions(
    screen.getByLabelText("将关联账单迁移到"),
    "culture",
  );
  await user.click(screen.getByRole("button", { name: "确认删除分类" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.deleteCategory).toHaveBeenCalledWith(
    "sport",
    "b".repeat(64),
    "culture",
    "fictional-token",
  );
  expect(screen.queryByRole("button", { name: "查看运动户外消费" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "查看文化休闲消费" }),
  ).toBeInTheDocument();
});

it("cancels deletion without writing and keeps edits visible after a conflict", async () => {
  const user = userEvent.setup();
  const remove = vi.spyOn(api, "deleteCategory");
  vi.spyOn(api, "updateCategory").mockRejectedValue(
    new Error("分类版本过期，请刷新"),
  );
  render(<App initialView="categories" />);
  await user.click(await screen.findByRole("button", { name: "删除攀岩" }));
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(remove).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "编辑攀岩" }));
  await user.type(screen.getByLabelText("分类名称"), "体验");
  await user.click(screen.getByRole("button", { name: "保存分类" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("分类版本过期");
  expect(screen.getByLabelText("分类名称")).toHaveValue("攀岩体验");
});

it("ignores an older root response after selecting a child", async () => {
  const user = userEvent.setup();
  let finish!: (result: CategorySpending) => void;
  const root = new Promise<CategorySpending>((resolve) => {
    finish = resolve;
  });
  vi.mocked(api.categorySpending).mockImplementation((id) =>
    id === "sport"
      ? root
      : Promise.resolve({
          category: categories[2]!,
          records: [],
          total_cents: 0,
        }),
  );
  render(<App initialView="categories" />);
  await user.click(
    await screen.findByRole("button", { name: "查看运动户外消费" }),
  );
  await user.click(screen.getByRole("button", { name: "攀岩" }));
  await screen.findByText("这个分类还没有已确认的净消费。");
  await act(async () => {
    finish({
      category: categories[1]!,
      records: [spendingRecord],
      total_cents: 32800,
    });
    await root;
  });
  expect(screen.queryByRole("row", { name: /虚构秋日演出/ })).toBeNull();
});

it("paginates all category records and closes a saved bill while preserving list scroll", async () => {
  const user = userEvent.setup();
  const records = Array.from({ length: 51 }, (_, index) => ({
    ...spendingRecord,
    id: `record-${String(index).padStart(3, "0")}`,
    description: `虚构消费${index}`,
  }));
  vi.mocked(api.categorySpending).mockResolvedValue({
    category: categories[0]!,
    records,
    total_cents: 1672800,
  });
  vi.spyOn(api, "update").mockResolvedValue(
    detailFor({ ...bill, revision: 2 }),
  );
  render(<App initialView="categories" />);
  await user.click(
    await screen.findByRole("button", { name: "查看文化休闲消费" }),
  );
  await screen.findByRole("button", { name: "消费明细下一页" });
  await user.click(screen.getByRole("button", { name: "消费明细下一页" }));
  expect(screen.getByLabelText("消费明细页码")).toHaveValue("2");
  await user.click(screen.getByRole("button", { name: "消费明细上一页" }));
  const scroller = screen.getByRole("region", { name: "滚动消费明细" });
  scroller.scrollTop = 280;
  fireEvent.scroll(scroller);
  await user.click(screen.getAllByRole("row")[1]!);
  await user.type(await screen.findByLabelText("消费标题"), "修订");
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("complementary", { name: "逐笔核对" }),
    ).toBeNull(),
  );
  expect(screen.getByRole("region", { name: "滚动消费明细" }).scrollTop).toBe(
    280,
  );
  expect(api.categorySpending).toHaveBeenCalledTimes(2);
});

it("protects an unsaved bill when returning to the category grid", async () => {
  const user = userEvent.setup();
  vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App initialView="categories" />);
  await user.click(
    await screen.findByRole("button", { name: "查看文化休闲消费" }),
  );
  await user.click(await screen.findByRole("row", { name: /虚构秋日演出/ }));
  await user.type(await screen.findByLabelText("消费标题"), "未保存");
  await user.click(screen.getByRole("button", { name: /返回分类管理/ }));
  expect(screen.getByLabelText("消费标题")).toHaveValue(
    bill.description + "未保存",
  );
  expect(screen.queryByRole("button", { name: "查看运动户外消费" })).toBeNull();
});

import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { count } from "../format";
import type { Category } from "../models";
import { CategoryDeleteDialog } from "./CategoryDeleteDialog";
import { CategoryDialog } from "./CategoryDialog";
import { CategoryEditor } from "./CategoryEditor";

type Inventory = Awaited<ReturnType<typeof api.categoriesForManagement>>;
type Step =
  { mode: "list" | "add" } | { mode: "edit" | "delete"; category: Category };

export function BillCategoryManager({
  token,
  onClose,
  onBusy,
  onDirty,
  onChanged,
}: {
  token: string;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
  onDirty: (dirty: boolean) => void;
  onChanged: (
    categories: Category[],
    message: string,
    replacement?: string,
  ) => void | Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<Step>({ mode: "list" });
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const [unused, setUnused] = useState(false);
  const toList = () => setStep({ mode: "list" });

  useEffect(() => {
    if (step.mode === "list") dialog.current?.showModal();
  }, [step.mode]);

  useEffect(() => {
    if (step.mode !== "list") return;
    let active = true;
    setInventory(null);
    setError("");
    void api
      .categoriesForManagement()
      .then((data) => {
        if (active) setInventory(data);
      })
      .catch((error) => {
        if (active) setError(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [step.mode, reload]);

  async function finish(
    categories: Category[],
    message: string,
    replacement?: string,
  ) {
    await onChanged(categories, message, replacement);
    toList();
  }

  if (inventory && step.mode === "delete")
    return (
      <CategoryDeleteDialog
        category={step.category}
        categories={inventory.categories}
        token={token}
        onClose={toList}
        onBusy={onBusy}
        onDeleted={(categories, replacement) =>
          finish(categories, "分类已删除。", replacement)
        }
      />
    );

  if (inventory && step.mode === "edit")
    return (
      <CategoryEditor
        category={step.category}
        categories={inventory.categories}
        token={token}
        onBusy={onBusy}
        onDirty={onDirty}
        onClose={toList}
        onChanged={finish}
      />
    );

  if (inventory && step.mode === "add") {
    return (
      <CategoryDialog
        categories={inventory.categories}
        parent=""
        token={token}
        onBusy={onBusy}
        onDirty={onDirty}
        onClose={toList}
        onCreated={(_, categories) => finish(categories, "新分类已添加。")}
      />
    );
  }

  const search = query.trim().toLocaleLowerCase();
  const visible = inventory?.categories.filter((category) => {
    const path = [category.parent_name, category.name]
      .filter(Boolean)
      .join(" / ");
    return (
      path.toLocaleLowerCase().includes(search) &&
      (!unused || inventory.usage[category.id] === 0)
    );
  });

  return (
    <dialog
      ref={dialog}
      className="bill-category-manager"
      aria-labelledby="manage-category-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-heading">
        <h2 id="manage-category-title">管理分类</h2>
        <p>
          使用笔数涵盖全账本，包括待核对和归档账单。大类的笔数包含它的小类。
        </p>
      </div>
      <label htmlFor="manage-category-search">搜索分类</label>
      <input
        id="manage-category-search"
        type="search"
        autoFocus
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="输入大类或小类名称"
      />
      <div className="bill-category-manager-controls">
        <label>
          <input
            type="checkbox"
            checked={unused}
            onChange={(event) => setUnused(event.target.checked)}
          />{" "}
          仅显示从未使用
        </label>
        <button
          type="button"
          className="text-button"
          disabled={!inventory}
          onClick={() => setStep({ mode: "add" })}
        >
          ＋ 新分类
        </button>
      </div>
      <div
        className="bill-category-manager-list"
        role="region"
        aria-label="分类列表"
        tabIndex={0}
      >
        {error && (
          <p className="form-error" role="alert">
            {error}{" "}
            <button
              type="button"
              className="quiet-button"
              onClick={() => setReload((value) => value + 1)}
            >
              重试
            </button>
          </p>
        )}
        {!error && !inventory && <p role="status">正在读取分类…</p>}
        {visible?.length === 0 && (
          <p className="field-help">没有符合条件的分类。</p>
        )}
        {visible?.map((category) => (
          <div className="bill-category-manager-item" key={category.id}>
            <div>
              <strong>
                {[category.parent_name, category.name]
                  .filter(Boolean)
                  .join(" / ")}
              </strong>
              <small>
                {inventory?.usage[category.id] === 0
                  ? "从未使用"
                  : `${count(inventory?.usage[category.id] ?? 0)} 笔账单`}
              </small>
            </div>
            <button
              type="button"
              className="quiet-button"
              aria-label={`编辑${category.name}`}
              onClick={() => setStep({ mode: "edit", category })}
            >
              编辑
            </button>
            <button
              type="button"
              className="quiet-button category-delete"
              aria-label={`删除${category.name}`}
              onClick={() => setStep({ mode: "delete", category })}
            >
              删除
            </button>
          </div>
        ))}
      </div>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>
          完成
        </button>
      </div>
    </dialog>
  );
}

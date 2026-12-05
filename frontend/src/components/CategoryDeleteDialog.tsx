import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { count } from "../format";
import type { Category, CategoryDetail } from "../models";

export function CategoryDeleteDialog({
  category,
  categories,
  token,
  onClose,
  onDeleted,
  onBusy,
}: {
  category: Category;
  categories: Category[];
  token: string;
  onClose: () => void;
  onDeleted: (
    categories: Category[],
    replacement: string,
  ) => void | Promise<void>;
  onBusy: (busy: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<CategoryDetail | null>(null);
  const [replacement, setReplacement] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    let current = true;
    void api
      .categoryDetail(category.id)
      .then((result) => {
        if (current) setPreview(result);
      })
      .catch((error) => {
        if (current) setError(errorMessage(error));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [category.id]);
  async function remove() {
    if (!preview || busy) return;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const result = await api.deleteCategory(
        category.id,
        preview.delete_token,
        replacement,
        token,
      );
      await onDeleted(result.categories, replacement);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="delete-category-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void remove();
        }}
      >
        <div className="dialog-heading">
          <h2 id="delete-category-title">删除「{category.name}」？</h2>
          <p>
            删除会影响所有月份和年份使用此分类的账单。账单、原始流水与审计历史都会保留。
          </p>
        </div>
        {loading && <p role="status">正在检查关联账单…</p>}
        <fieldset disabled={busy}>
          {preview && (
            <>
              {preview.child_count > 0 && (
                <p className="category-delete-warning">
                  将同时删除其下 {count(preview.child_count)} 个小类。
                </p>
              )}
              <p className="category-delete-warning">
                关联 {count(preview.bill_count)} 条账单
                {preview.archived_bill_count > 0 &&
                  `（含 ${count(preview.archived_bill_count)} 条归档账单）`}
                。
                {preview.bill_count > 0
                  ? "请指定新的分类，迁移和删除会一起保存。"
                  : "可以直接删除。"}
              </p>
              {preview.bill_count > 0 && (
                <>
                  <label htmlFor="category-replacement">将关联账单迁移到</label>
                  <select
                    id="category-replacement"
                    value={replacement}
                    required
                    onChange={(event) => setReplacement(event.target.value)}
                  >
                    <option value="">请选择分类</option>
                    {categories
                      .filter(
                        (item) =>
                          item.id !== category.id &&
                          item.parent_id !== category.id,
                      )
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {[item.parent_name, item.name]
                            .filter(Boolean)
                            .join(" / ")}
                        </option>
                      ))}
                  </select>
                </>
              )}
            </>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="submit"
              className="danger-button"
              disabled={!preview || (preview.bill_count > 0 && !replacement)}
            >
              {busy ? "正在删除…" : "确认删除分类"}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}

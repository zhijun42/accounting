import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import type { Category } from "../models";

type Props = {
  categories: Category[];
  parent: string;
  token: string;
  onClose: () => void;
  onCreated: (id: string, categories: Category[]) => void | Promise<void>;
  onBusy: (busy: boolean) => void;
  category?: Category;
  onDirty?: ((dirty: boolean) => void) | undefined;
  management?: {
    onAddChild?: () => void;
    onEditChild?: (category: Category) => void;
    onDeleteChild?: (category: Category) => void;
    onDelete?: () => void;
  };
};

export function CategoryDialog({
  categories,
  parent,
  token,
  onClose,
  onCreated,
  onBusy,
  category,
  onDirty,
  management,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(category?.name ?? "");
  const [root, setRoot] = useState(parent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changed = useRef(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => () => onDirty?.(false), [onDirty]);
  function leave(action: () => void) {
    if (
      !busy &&
      (!changed.current || window.confirm("分类还有未保存的修改。放弃修改吗？"))
    )
      action();
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="category-title"
      onCancel={(event) => {
        event.preventDefault();
        leave(onClose);
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          onBusy(true);
          setError("");
          const save = category
            ? api.updateCategory(
                category.id,
                name.trim(),
                root,
                category.revision,
                token,
              )
            : api.createCategory(name.trim(), root, token);
          void save
            .then((result) => onCreated(result.id, result.categories))
            .catch((error) => setError(errorMessage(error)))
            .finally(() => {
              setBusy(false);
              onBusy(false);
            });
        }}
      >
        <div className="dialog-heading">
          <h2 id="category-title">
            {management && category
              ? `编辑分类 · ${category.name}`
              : category
                ? "编辑生活分类"
                : management
                  ? "添加小类"
                  : "添加一个生活分类"}
          </h2>
          <p>
            {management
              ? "分类的修改会应用到所有使用该分类的账单，涵盖所有月份和年份。"
              : category
                ? "修改名称不会丢失账单；小类可调整所属大类。"
                : "可以是新的大类，也可以更具体一点。"}
          </p>
        </div>
        <fieldset disabled={busy}>
          {category?.parent_id !== null && (
            <>
              <label htmlFor="category-parent">所属大类</label>
              <select
                id="category-parent"
                value={root}
                disabled={!!management && !category}
                onChange={(event) => {
                  setRoot(event.target.value);
                  changed.current = true;
                  onDirty?.(true);
                }}
              >
                {!category?.parent_id && (
                  <option value="">新的大类（无上级）</option>
                )}
                {categories
                  .filter((item) => !item.parent_id)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
              </select>
            </>
          )}
          <label htmlFor="category-name">分类名称</label>
          <input
            id="category-name"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              changed.current = true;
              onDirty?.(true);
            }}
            required
            maxLength={40}
            placeholder="例如：攀岩、游泳、音乐剧"
            autoComplete="off"
            autoFocus
          />
          <p className="field-help">
            不设置“其他”；不确定的消费可以先留待核对。
          </p>
          {management?.onAddChild && category && (
            <section className="category-edit-children" aria-label="小类">
              <h3>小类</h3>
              {categories
                .filter((item) => item.parent_id === category.id)
                .map((item) => (
                  <div key={item.id} className="category-edit-child">
                    <span>{item.name}</span>
                    <button
                      type="button"
                      className="quiet-button"
                      aria-label={`编辑小类${item.name}`}
                      onClick={() =>
                        leave(() => management.onEditChild?.(item))
                      }
                    >
                      编辑
                    </button>
                    {management.onDeleteChild && (
                      <button
                        type="button"
                        className="quiet-button category-delete"
                        aria-label={`删除小类${item.name}`}
                        onClick={() =>
                          leave(() => management.onDeleteChild?.(item))
                        }
                      >
                        删除
                      </button>
                    )}
                  </div>
                ))}
              <button
                type="button"
                className="quiet-button"
                onClick={() => leave(() => management.onAddChild?.())}
              >
                ＋ 添加小类
              </button>
            </section>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            {management?.onDelete && (
              <button
                type="button"
                className="quiet-button category-delete"
                onClick={() => leave(() => management.onDelete?.())}
              >
                删除分类
              </button>
            )}
            <button
              type="button"
              className="secondary-button"
              onClick={() => leave(onClose)}
            >
              取消
            </button>
            <button type="submit" className="primary-button">
              {busy ? "正在保存…" : category ? "保存分类" : "添加分类"}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}

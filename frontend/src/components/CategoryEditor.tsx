import { useState } from "react";
import type { Category } from "../models";
import { CategoryDeleteDialog } from "./CategoryDeleteDialog";
import { CategoryDialog } from "./CategoryDialog";

type Step =
  | { mode: "edit"; category: Category }
  | { mode: "delete"; category: Category; returnTo: Category }
  | { mode: "add" };

export function CategoryEditor({
  category: initial,
  categories,
  token,
  onClose,
  onChanged,
  onBusy,
  onDirty,
}: {
  category: Category;
  categories: Category[];
  token: string;
  onClose: () => void;
  onChanged: (
    categories: Category[],
    message: string,
    replacement?: string,
  ) => void | Promise<void>;
  onBusy: (busy: boolean) => void;
  onDirty: (dirty: boolean) => void;
}) {
  const [step, setStep] = useState<Step>({ mode: "edit", category: initial });
  const returnToInitial = () => setStep({ mode: "edit", category: initial });

  if (step.mode === "delete")
    return (
      <CategoryDeleteDialog
        category={step.category}
        categories={categories}
        token={token}
        onClose={() => setStep({ mode: "edit", category: step.returnTo })}
        onBusy={onBusy}
        onDeleted={(updated, replacement) =>
          onChanged(updated, "分类已删除。", replacement)
        }
      />
    );

  const category = step.mode === "edit" ? step.category : undefined;
  const isInitialCategory = category?.id === initial.id;
  return (
    <CategoryDialog
      key={category?.id ?? "new-child"}
      {...(category ? { category } : {})}
      categories={categories}
      parent={category ? (category.parent_id ?? "") : initial.id}
      token={token}
      onClose={isInitialCategory ? onClose : returnToInitial}
      onBusy={onBusy}
      onDirty={onDirty}
      onCreated={(_, updated) =>
        onChanged(updated, category ? "分类已更新。" : "小类已添加。")
      }
      management={{
        ...(category && {
          onDelete: () =>
            setStep({ mode: "delete", category, returnTo: category }),
        }),
        ...(category?.parent_id === null && {
          onAddChild: () => setStep({ mode: "add" }),
          onEditChild: (item: Category) =>
            setStep({ mode: "edit", category: item }),
          onDeleteChild: (item: Category) =>
            setStep({ mode: "delete", category: item, returnTo: category }),
        }),
      }}
    />
  );
}

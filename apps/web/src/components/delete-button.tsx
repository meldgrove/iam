import { useReview } from "@/modules/access/review";
import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@meldgrove/ui/button";
import { ConfirmDialog } from "@meldgrove/ui/confirm-dialog";
import type { ActionResult } from "@iam/shared/api/iam";
import { api, ApiError, errorMessage } from "@/lib/api";

/**
 * A Delete button that asks first, then sends DELETE `path`, toasts the
 * answer's message and calls `onDeleted` (e.g. to open the list). An error,
 * such as a 409 because the record is still in use, shows its message; the
 * dialog stays open.
 */
export function DeleteButton(props: {
  path: string;
  title: ReactNode;
  description?: ReactNode;
  /** Default: "Delete". */
  label?: string;
  onDeleted: (result: ActionResult) => unknown;
}) {
  const review = useReview();
  const [open, setOpen] = useState(false);
  const label = props.label ?? "Delete";
  const remove = useMutation({
    mutationFn: () => review.run((query) => api.delete<ActionResult>(props.path + query)),
    onSuccess: async (result) => {
      toast.success(result.message);
      await props.onDeleted(result);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "cancelled") {
        setOpen(false);
        return;
      }
      toast.error(errorMessage(error));
    },
  });
  return (
    <>
      <Button type="button" variant="destructive" onClick={() => setOpen(true)}>
        {label}
      </Button>
      {review.dialog}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={props.title}
        description={props.description}
        confirmLabel={label}
        destructive
        onConfirm={() => remove.mutateAsync()}
      />
    </>
  );
}

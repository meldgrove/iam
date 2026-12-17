import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import type { ActionResult } from "@iam/shared/api/iam";
import { api, errorMessage } from "@/lib/api";

/**
 * A button's action: posts to `path` and toasts the answer's message. An
 * error (e.g. a 409 because the state changed meanwhile) shows its message as
 * an error toast.
 */
export function useAction(options: { onDone?: (result: ActionResult) => void } = {}) {
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api.post<ActionResult>(path, body),
    onSuccess: (result) => {
      toast.success(result.message);
      options.onDone?.(result);
    },
    onError: (error) => {
      toast.error(errorMessage(error));
    },
  });
}

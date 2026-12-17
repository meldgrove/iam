import { useState } from "react";
import { Button } from "@meldgrove/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@meldgrove/ui/dialog";
import type { Impact } from "@iam/shared/api/access";
import { ApiError } from "@/lib/api";

export function useReview() {
  const [pending, setPending] = useState<{
    impact: Impact;
    message: string;
    resolve: (ok: boolean) => void;
  }>();
  async function run<T>(send: (query: string) => Promise<T>): Promise<T> {
    let query = "";
    for (;;) {
      try {
        return await send(query);
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== "review_access") throw error;
        const impact = (error.body as { error: Impact }).error;
        const ok = await new Promise<boolean>((resolve) =>
          setPending({ impact, message: error.message, resolve }),
        );
        if (!ok) throw new ApiError(422, "cancelled", "Review cancelled.");
        query = "?review=" + impact.review;
      }
    }
  }
  function close(ok: boolean) {
    pending?.resolve(ok);
    setPending(undefined);
  }
  const dialog = pending ? (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close(false);
      }}
    >
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Review access changes</DialogTitle>
          <DialogDescription>
            {pending.message} {pending.impact.changes.length} affected. Confirm to save and queue account
            changes for everyone shown.
          </DialogDescription>
        </DialogHeader>
        <div className="grid max-h-[55vh] gap-3 overflow-y-auto">
          {pending.impact.changes.map((row) => (
            <section key={row.id} className="grid gap-2 rounded-lg border p-3 text-sm">
              <strong>
                {row.name} · #{row.id}
              </strong>
              <div className="grid gap-3 sm:grid-cols-2">
                {(["before", "after"] as const).map((key) => (
                  <div key={key} className="min-w-0">
                    <h3 className="text-muted-foreground capitalize">{key}</h3>
                    {row[key].length
                      ? row[key].map((item, i) => (
                          <div key={i} className="break-words">
                            {item}
                          </div>
                        ))
                      : "No access"}
                  </div>
                ))}
              </div>
              {row.apply.map((item) => (
                <div key={item} className="font-medium">
                  {item}
                </div>
              ))}
            </section>
          ))}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button onClick={() => close(true)}>Confirm and apply</Button>
        </div>
      </DialogContent>
    </Dialog>
  ) : null;
  return { run, dialog };
}

import { useQuery } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAction } from "@/hooks/use-action";
import { teamsQuery } from "@/modules/policy/api";
import { renderPage, requests, stubApi } from "@/test-utils";

afterEach(() => vi.unstubAllGlobals());

/** A list with people counts, next to an action on a person that changes them. */
function Teams() {
  const teams = useQuery(teamsQuery);
  const archive = useAction();
  return (
    <>
      <p>Members: {teams.data?.[0]?.memberCount}</p>
      <button disabled={archive.isPending} onClick={() => archive.mutate({ path: "/people/7/archive" })}>
        Archive
      </button>
    </>
  );
}

describe("fresh data after a change", () => {
  it("loads everything on screen again before the change ends, whatever page made it", async () => {
    stubApi({
      "GET /teams": [{ body: [{ id: 1, memberCount: 2 }] }, { body: [{ id: 1, memberCount: 1 }] }],
      "POST /people/7/archive": { body: { id: 7, message: "Archived Ada Lovelace." } },
    });
    renderPage(<Teams />);
    expect(await screen.findByText("Members: 2")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Archive" })).toBeEnabled());
    expect(screen.getByText("Members: 1")).toBeVisible();
  });

  it("loads nothing again when the change was refused", async () => {
    const fetch = stubApi({
      "GET /teams": { body: [{ id: 1, memberCount: 2 }] },
      "POST /people/7/archive": {
        status: 409,
        body: { error: { code: "lifecycle", message: "Finish or cancel the open workflow first." } },
      },
    });
    renderPage(<Teams />);
    expect(await screen.findByText("Members: 2")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(await screen.findByText("Finish or cancel the open workflow first.")).toBeVisible();
    expect(requests(fetch, "GET /teams")).toHaveLength(1);
  });
});

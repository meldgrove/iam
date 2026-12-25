import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "@/lib/query";
import { createAppRouter } from "@/router";

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

const me = {
  id: 1,
  email: "admin@example.invalid",
  displayName: "Admin",
  name: "Admin",
  role: "superadmin",
  isApprover: true,
  isAdmin: true,
  organizationName: "Example",
  accountUrl: "",
  updatesButton: false,
  readOnly: false,
  version: "1",
  counts: { openTasks: 0, failedJobs: 0, heldJobs: 0, openRequests: 0 },
};

it("opens a user again with what the last edit saved", async () => {
  let bob = {
    id: 2,
    email: "bob@example.invalid",
    displayName: "Bob",
    role: "admin",
    isActive: true,
    roleSource: "local",
    linked: true,
    person: null,
    lastLogin: null,
  };
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).split("?")[0]!.replace("/api/v1", "");
      if (path === "/me") return reply(me);
      if (path === "/users") return reply([bob]);
      if (path === "/users/options") return reply({ people: [] });
      if (path === "/users/2" && init?.method === "PUT") {
        bob = { ...bob, ...JSON.parse(String(init.body)) };
        return reply({ id: 2, message: "Saved." });
      }
      if (path === "/users/2") return reply(bob);
      return reply({ error: { code: "not_found", message: "Not found" } }, 404);
    }),
  );
  const user = userEvent.setup();
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ["/admin/users"] }),
    queryClient,
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  await user.click(await screen.findByRole("link", { name: "bob@example.invalid" }));
  await user.selectOptions(await screen.findByLabelText("Role"), "viewer");
  await user.click(screen.getByLabelText("Active"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(bob).toMatchObject({ role: "viewer", isActive: false }));

  // Only the name changes now: role and status must stay as saved.
  await user.click(await screen.findByRole("link", { name: "bob@example.invalid" }));
  const name = await screen.findByLabelText("Display name");
  await user.clear(name);
  await user.type(name, "Robert");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(bob.displayName).toBe("Robert"));
  expect(bob).toMatchObject({ role: "viewer", isActive: false });
});

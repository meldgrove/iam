import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { UserRow } from "@iam/shared/api/iam";
import { renderPage, requests, stubApi } from "@/test-utils";
import { BundledAccess } from "./bundled-access";

vi.mock("@/hooks/use-me", () => ({ useMe: () => ({ id: 1 }) }));
afterEach(() => vi.unstubAllGlobals());

const user = {
  id: 2,
  email: "ada@example.invalid",
  isActive: true,
  iamAccess: false,
  role: "viewer",
} as UserRow;
const account = {
  app: null,
  onboarding: true,
  groups: null,
  subject: null,
  login: null,
  pending: null,
  recovery: null,
};

it("shows approval even without groups and clears it after withdrawal", async () => {
  const hub = { ...account, app: "hub", subject: "101", onboarding: false };
  stubApi({
    "GET /admin/bundled/2": [{ body: [hub] }, { body: [{ ...hub, groups: [] }] }, { body: [hub] }],
    "POST /admin/bundled/2": { body: { saved: true } },
  });
  renderPage(<BundledAccess user={user} issuer="https://login.example.invalid" />);
  expect(await screen.findByText("Not approved")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(await screen.findByText("Approved")).toBeVisible();
  expect(screen.getByLabelText("hub groups")).toHaveAccessibleDescription("Approved");
  await userEvent.click(screen.getByRole("button", { name: "Withdraw" }));
  expect(await screen.findByText("Not approved")).toBeVisible();
});

it("shows an enrollment code until it is dismissed and keeps no copy", async () => {
  const fetch = stubApi({
    "GET /admin/bundled/2": { body: [account] },
    "POST /admin/bundled/2": { body: { code: "one-time-code" } },
  });
  const { client } = renderPage(<BundledAccess user={user} issuer="https://login.example.invalid" />);
  await userEvent.click(await screen.findByRole("button", { name: "Issue first enrollment code" }));
  expect(await screen.findByLabelText("Enrollment code")).toHaveValue("one-time-code");
  await waitFor(() => expect(requests(fetch, "GET /admin/bundled/2")).toHaveLength(2));
  await userEvent.click(screen.getByRole("button", { name: "Dismiss code" }));
  expect(screen.queryByLabelText("Enrollment code")).toBeNull();
  const kept = client.getMutationCache().getAll();
  expect(JSON.stringify(kept.map((mutation) => mutation.state))).not.toContain("one-time-code");
});

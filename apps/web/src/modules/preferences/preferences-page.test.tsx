import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage, requests, stubApi } from "@/test-utils";
import { MyAccessPage } from "@/modules/access/requests";
import { me } from "@/modules/people/fixtures";
import { PreferencesPage } from "./preferences-page";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.classList.remove("dark");
});

const ACCOUNT_URL = "https://sso.example.invalid/realms/example/account/";

const bundledIssuer = "https://login.example.invalid";
const account = {
  email: "viewer@example.invalid",
  login: "viewer@example.invalid",
  verified: false,
  delivery: "available",
  remembered: false,
  authenticatedAt: "2026-02-01T10:00:00Z",
};
const bundled = {
  "GET /me": { body: { ...me("viewer"), bundledIssuer } },
  "GET /me/security": { body: account },
  "GET /me/passkeys": { body: [] },
};

describe("my settings", () => {
  it("verifies the signed-in email and keeps codes out of the mutation cache", async () => {
    const fetch = stubApi({
      ...bundled,
      "GET /me/security": [{ body: account }, { body: account }, { body: { ...account, verified: true } }],
      "POST /me/email/send": { body: { sent: true } },
      "POST /me/email/verify": [
        { status: 422, body: { error: { code: "invalid_code", message: "Invalid code" } } },
        { body: { verified: true } },
      ],
    });
    const user = userEvent.setup();
    const { client } = renderPage(<PreferencesPage />);
    expect(await screen.findByText("Unverified")).toBeVisible();
    expect(screen.getByText(account.email)).toBeVisible();
    expect(screen.getByRole("button", { name: "Verify my passkey" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Send verification code" }));
    expect(requests(fetch, "POST /me/email/send")[0]?.body).toEqual({});
    const input = await screen.findByLabelText("Email verification code");
    expect(input).toHaveAttribute("type", "password");
    await user.type(input, "bad-code{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid code");
    expect(input).toHaveValue("");
    await user.type(input, "secret-code");
    await user.click(screen.getByRole("button", { name: "Verify email" }));
    expect(await screen.findByText("Verified")).toBeVisible();
    expect(input).not.toBeInTheDocument();
    expect(requests(fetch, "POST /me/email/verify")[1]?.body).toEqual({ code: "secret-code" });
    for (const change of client.getMutationCache().getAll())
      expect(JSON.stringify(change.state)).not.toContain("secret-code");
  });

  it("lets a personal user resume after reauthentication and resend or dismiss the code form", async () => {
    const fetch = stubApi({
      "GET /my-access": { body: { name: "Ada", passkeysOnly: true, bundledIssuer } },
      "GET /me/security": { body: { ...account, login: "member-1" } },
      "GET /me/passkeys": { body: [] },
      "POST /me/email/send": { body: { sent: true } },
    });
    const user = userEvent.setup();
    renderPage(<MyAccessPage />);
    await user.click(await screen.findByRole("button", { name: "I already have a code" }));
    expect(screen.getByText(/member-1/)).toBeVisible();
    expect(requests(fetch, "GET /me")).toHaveLength(0);
    const input = screen.getByLabelText("Email verification code");
    await user.type(input, "old-code");
    await user.click(screen.getByRole("button", { name: "Resend code" }));
    expect(await screen.findByText(/Check your inbox/)).toBeVisible();
    expect(input).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(input).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a passkey" })).toBeVisible();
  });

  it("can remember and forget this account without sending any identity from the browser", async () => {
    const fetch = stubApi({
      ...bundled,
      "GET /me/security": [{ body: account }, { body: { ...account, remembered: true } }, { body: account }],
      "POST /me/browser": { body: { ok: true } },
    });
    const user = userEvent.setup();
    renderPage(<PreferencesPage />);
    await user.click(await screen.findByRole("button", { name: "Remember this account" }));
    await user.click(await screen.findByRole("button", { name: "Forget this account" }));
    expect(await screen.findByRole("button", { name: "Remember this account" })).toBeVisible();
    expect(requests(fetch, "POST /me/browser").map(({ body }) => body)).toEqual([
      { remember: true },
      { remember: false },
    ]);
  });

  it.each([
    ["readOnly", /read-only mode/],
    ["unconfigured", /enable email delivery/],
  ] as const)(
    "explains why delivery is unavailable (%s) and keeps passkeys accessible",
    async (delivery, message) => {
      stubApi({ ...bundled, "GET /me/security": { body: { ...account, delivery } } });
      renderPage(<PreferencesPage />);
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole("button", { name: "Send verification code" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Add a passkey" })).toBeVisible();
    },
  );

  it("offers a private, dismissible enrollment code to a bundled viewer", async () => {
    const fetch = stubApi({
      ...bundled,
      "POST /me/passkeys": [{ body: { code: "one-time-code" } }, { body: { code: "another-code" } }],
    });
    const user = userEvent.setup();
    const { client } = renderPage(<PreferencesPage />);
    const add = () => screen.findByRole("button", { name: "Add a passkey" });
    await user.click(await add());
    const field = await screen.findByLabelText("Enrollment code");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveValue("one-time-code");
    expect(screen.getByRole("link", { name: /enroll/ })).toHaveAttribute("href", bundledIssuer + "/enroll");
    expect(requests(fetch, "POST /me/passkeys")[0]?.body).toEqual({});
    await user.click(screen.getByRole("button", { name: "Dismiss code" }));
    expect(field).not.toBeInTheDocument();
    expect(client.getMutationCache().getAll()[0]?.state.data).toBeUndefined();
    await user.click(await add());
    expect(await screen.findByLabelText("Enrollment code")).toHaveValue("another-code");
  });

  it("shows a registered passkey, saves its name and protects the last key", async () => {
    const key = "a".repeat(64);
    const original = { key, label: null, createdAt: null, canRemove: false };
    const fetch = stubApi({
      ...bundled,
      "GET /me/passkeys": [{ body: [original] }, { body: [{ ...original, label: "Desk key" }] }],
      "POST /me/passkeys/manage": { body: { saved: true } },
    });
    const user = userEvent.setup();
    renderPage(<PreferencesPage />);
    expect(await screen.findByText(/Passkey · aaaaaa/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Rename" }));
    await user.type(screen.getByLabelText("Passkey name"), "Desk key");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Desk key")).toBeVisible();
    expect(requests(fetch, "POST /me/passkeys/manage")[0]?.body).toEqual({
      action: "rename",
      key,
      label: "Desk key",
    });
  });

  it("shows sign-in history and highlights only the key verified by the server", async () => {
    const key = "a".repeat(64);
    const original = { key, label: "Security key", createdAt: null, canRemove: true, lastUsedAt: null };
    const used = { ...original, key: "b".repeat(64), lastUsedAt: account.authenticatedAt };
    const fetch = stubApi({
      ...bundled,
      "GET /me/passkeys": { body: [original, used] },
      "POST /me/passkeys/manage": [{ body: { challenge: "once" } }, { body: { key: used.key } }],
    });
    const user = userEvent.setup();
    renderPage(<PreferencesPage />);
    expect(await screen.findByText("No sign-ins yet")).toBeVisible();
    expect(screen.getByText(/Last used/)).toHaveAttribute("datetime", account.authenticatedAt);
    await user.click(screen.getByRole("button", { name: "Test passkey" }));
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
    const source = document.querySelector("iframe")!.contentWindow;
    const data = { type: "test-proof", assertion: { id: "credential" } };
    window.dispatchEvent(new MessageEvent("message", { source, origin: bundledIssuer, data }));
    const match = await screen.findByText("Passkey verified");
    expect(match.closest("li")).toHaveTextContent("bbbbbb");
    expect(requests(fetch, "POST /me/passkeys/manage").map((r) => r.body)).toEqual([
      { action: "testChallenge" },
      { action: "test", assertion: data.assertion },
    ]);
  });

  it("offers native display name and passkey settings without password instructions", async () => {
    const accountUrl = "https://login.example.invalid/account?from=iam";
    stubApi({ "GET /me": { body: { ...me("viewer"), nativeSignIn: true, accountUrl } } });
    renderPage(<PreferencesPage />);
    const link = await screen.findByRole("link", { name: "Edit name and passkeys" });
    expect(link).toHaveAttribute("href", accountUrl);
    expect(link).not.toHaveAttribute("target");
    expect(screen.getByText(/existing passkey/)).toBeVisible();
    expect(screen.queryByText(/password/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).not.toBeInTheDocument();
  });

  it("links to the sign-in provider's account page", async () => {
    stubApi({
      "GET /me": { body: { ...me("viewer"), accountUrl: ACCOUNT_URL } },
    });
    renderPage(<PreferencesPage />);
    expect(await screen.findByRole("link", { name: "Manage account" })).toHaveAttribute("href", ACCOUNT_URL);
    expect(screen.getByText(/two-step sign-in at the sign-in provider/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).not.toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Appearance" })).toBeVisible();
    expect(screen.getByRole("switch")).toBeChecked();
  });

  it("shows the account and sign-out without inventing a provider URL", async () => {
    stubApi({ "GET /me": { body: me("viewer") } });
    renderPage(<PreferencesPage />);
    expect(await screen.findByRole("radiogroup", { name: "Appearance" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Manage account" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Account and security" })).toBeVisible();
    expect(screen.getByText(account.email)).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeVisible();
    expect(screen.queryByText("Unverified")).not.toBeInTheDocument();
  });

  it("keeps the appearance where every Meldgrove app keeps it", async () => {
    stubApi({ "GET /me": { body: me("viewer") } });
    const user = userEvent.setup();
    renderPage(<PreferencesPage />);
    await user.click(await screen.findByRole("radio", { name: "Dark" }));
    expect(localStorage.getItem("meldgrove.theme")).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
  });
});

import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage, requests, stubApi } from "@/test-utils";
import { me } from "@/modules/people/fixtures";
import { PreferencesPage } from "./preferences-page";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.classList.remove("dark");
});

const ACCOUNT_URL = "https://sso.example.invalid/realms/example/account/";

describe("my settings", () => {
  it("offers a private, dismissible enrollment code to a bundled viewer", async () => {
    const bundledIssuer = "https://login.example.invalid";
    const fetch = stubApi({
      "GET /me": { body: { ...me("viewer"), bundledIssuer } },
      "GET /me/passkeys": { body: [] },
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
      "GET /me": { body: { ...me("viewer"), bundledIssuer: "https://login.example.invalid" } },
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

  it("has no account card without an account page", async () => {
    stubApi({ "GET /me": { body: me("viewer") } });
    renderPage(<PreferencesPage />);
    expect(await screen.findByRole("radiogroup", { name: "Appearance" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Manage account" })).not.toBeInTheDocument();
    expect(screen.queryByText("Account")).not.toBeInTheDocument();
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

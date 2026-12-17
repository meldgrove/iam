import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeDirectory } from "@iam/shared/api/native";
import { renderPage, requests, stubApi } from "@/test-utils";
import { NativePage } from "./native-page";

const access = vi.hoisted(() => ({ superadmin: true }));
vi.mock("@/hooks/use-me", () => ({ useIsSuperadmin: () => access.superadmin }));
afterEach(() => {
  access.superadmin = true;
  vi.unstubAllGlobals();
});
const directory: NativeDirectory = {
  issuer: "https://login.example.invalid",
  people: [
    {
      personId: 17,
      name: "Ada Lovelace",
      email: "ada@example.invalid",
      sub: null,
      enabled: false,
      privileged: false,
      own: false,
      staff: null,
      protectedEnrollment: false,
    },
  ],
  teams: [{ id: 2, name: "Engineering" }],
  profiles: [],
  clients: [],
};
describe("Passkeys and apps", () => {
  it("only issues a code after confirmation and clears it on dismissal", async () => {
    access.superadmin = false;
    const mock = stubApi({
      "GET /admin/native": { body: directory },
      "POST /admin/native/people/17/enroll": {
        body: { sub: "subject", code: "one-time", expiresAt: "2026-12-13T11:00:00Z" },
      },
    });
    const user = userEvent.setup();
    renderPage(<NativePage />);
    await user.click(await screen.findByRole("button", { name: "Manage" }));
    expect(screen.queryByRole("tab", { name: "OpenID Connect apps" })).toBeNull();
    const button = screen.getByRole("button", { name: "Issue code" });
    expect(button).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: /I verified/ }));
    await user.click(button);
    expect(await screen.findByLabelText("Enrollment code")).toHaveValue("one-time");
    expect(screen.getByLabelText("Enrollment address")).toHaveValue(directory.issuer + "/enroll");
    expect(requests(mock, "POST /admin/native/people/17/enroll")[0]?.body).toEqual({
      verified: true,
      privileged: false,
    });
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByDisplayValue("one-time")).toBeNull());
  });
  it("loads nothing again after a link, which ends the session", async () => {
    const staff = { userId: 5, email: "ada@example.invalid", role: "viewer", linked: false } as const;
    const person = { ...directory.people[0]!, sub: "subject", enabled: true, staff };
    const mock = stubApi({
      "GET /admin/native": { body: { ...directory, people: [person] } },
      "POST /admin/native/identities/subject/link": { body: { revision: "revision" } },
    });
    const user = userEvent.setup();
    renderPage(<NativePage />);
    await user.click(await screen.findByRole("button", { name: "Manage" }));
    await user.click(screen.getByRole("button", { name: "Link IAM user" }));
    await user.click(screen.getByRole("button", { name: "Confirm link" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm link" })).toBeNull());
    expect(requests(mock, "POST /admin/native/identities/subject/link")[0]?.body).toEqual({
      verified: true,
      userId: 5,
      role: "viewer",
    });
    expect(requests(mock, "GET /admin/native")).toHaveLength(1);
  });
  it("limits client permissions to the selected scope and rules", async () => {
    const mock = stubApi({
      "GET /admin/native": { body: directory },
      "POST /admin/native/clients": { body: { id: "client", secret: "issued-once" } },
    });
    const user = userEvent.setup();
    renderPage(<NativePage />);
    await user.click(await screen.findByRole("tab", { name: "OpenID Connect apps" }));
    await user.click(screen.getByRole("button", { name: "Register app" }));
    await user.type(screen.getByLabelText("App name"), "Test");
    await user.type(screen.getByLabelText("Sign-in callback"), "https://app.example.invalid/callback");
    await user.type(screen.getByLabelText("After sign-out"), "https://app.example.invalid/login");
    await user.click(screen.getByRole("checkbox", { name: "Team · Engineering" }));
    await user.click(screen.getByRole("button", { name: "Register app" }));
    expect(await screen.findByLabelText("Client secret", { selector: "input" })).toHaveValue("issued-once");
    expect(requests(mock, "POST /admin/native/clients")[0]?.body).toMatchObject({
      rules: [{ source: "team", id: 2, groups: [] }],
      scopes: ["openid"],
      backchannelUri: null,
    });
  });
});

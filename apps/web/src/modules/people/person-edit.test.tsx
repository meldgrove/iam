import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { renderPage, requests, stubApi } from "@/test-utils";
import { personQuery } from "./api";
import { personDetail, personOptions } from "./fixtures";
import { EditPersonPage } from "./person-form";

afterEach(() => vi.unstubAllGlobals());

it("keeps the original edit version through a query refresh and leaves a rejected edit visible", async () => {
  const editVersion = "1".repeat(64);
  const message = "Copy your changes, then reload the page.";
  const fetch = stubApi({
    "GET /people/7": { body: personDetail({ editVersion }) },
    "GET /people/options": { body: personOptions },
    "PUT /people/7": { status: 409, body: { error: { code: "conflict", message } } },
  });
  const user = userEvent.setup();
  const { client } = renderPage(<EditPersonPage id={7} />);
  const field = await screen.findByLabelText("Notes");
  await user.type(field, "Unsaved");
  client.setQueryData(
    personQuery(7).queryKey,
    personDetail({ editVersion: "2".repeat(64), name: "Changed" }),
  );
  await screen.findByRole("heading", { name: "Edit Changed" });
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText(message)).toBeVisible();
  expect(field).toHaveValue("Unsaved");
  expect(requests(fetch, "PUT /people/7")[0]!.body).toMatchObject({ editVersion, notes: "Unsaved" });
});

import { UpdatesController } from "@meldgrove/ui/updates/core";
import { expect, it, vi } from "vitest";
import { verifyPasskey } from "./api";
import { updateTransport } from "./update-transport";

vi.mock("./api", () => ({ verifyPasskey: vi.fn() }));

it("prompts once without replaying the install, but stops on actual loss of access", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ error: { code: "native_reauth" } }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ error: { code: "forbidden" } }, { status: 403 }));
  vi.stubGlobal("fetch", send);
  const controller = new UpdatesController({ transport: updateTransport, appName: "Test", project: "test" });
  try {
    await controller.install({
      version: "1.2.3",
      preview: false,
      publishedAt: null,
      url: null,
      notes: [],
      changes: 0,
      installsAt: null,
      failed: null,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toBe("/api/v1/admin/updates/install");
    expect(verifyPasskey).toHaveBeenCalledOnce();
    expect(controller.getSnapshot()).toMatchObject({ stopped: false, waiting: false, pending: null });
    await controller.check();
    expect(controller.getSnapshot().stopped).toBe(true);
    expect(verifyPasskey).toHaveBeenCalledOnce();
  } finally {
    controller.dispose();
    vi.unstubAllGlobals();
  }
});

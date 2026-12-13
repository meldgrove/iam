import { fetchTransport, type UpdatesTransport } from "@meldgrove/ui/updates/core";
import { verifyPasskey } from "./api";

const http = fetchTransport({ url: "/api/v1/admin/updates" });

export const updateTransport: UpdatesTransport = {
  async request(input) {
    const answer = await http.request(input);
    const error = (answer.data as { error?: { code?: string; message?: string } } | null)?.error;
    if (answer.status !== 403 || error?.code !== "native_reauth") return answer;
    verifyPasskey();
    // A definite refusal clears the pending install. The updater treats a
    // raw 403 as lost access and a thrown error as a possible running install.
    return { status: 409, data: { error: error.message } };
  },
};

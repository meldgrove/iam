import { toast } from "sonner";
import { api } from "./api";
import { queryClient } from "./query";

// Keep a failed sign-out retryable even if a background request gets a 401.
// Successful sign-out or a new explicit sign-in leaves this document.
export let signingOut = false;

export async function signOut() {
  signingOut = true;
  const result = await api
    .post<{ redirect: string; idToken?: string; postLogout?: string }>("/auth/logout")
    .catch(() => null);
  if (!result) {
    toast.error("Could not confirm sign-out. Try signing out again.", {
      duration: Infinity,
      action: { label: "Retry sign-out", onClick: () => void signOut() },
    });
    return;
  }
  queryClient.clear();
  if (result.idToken && result.postLogout) {
    const form = document.createElement("form");
    form.method = "post";
    form.action = result.redirect;
    for (const [name, value] of Object.entries({
      id_token_hint: result.idToken,
      post_logout_redirect_uri: result.postLogout,
    })) {
      const field = document.createElement("input");
      Object.assign(field, { type: "hidden", name, value });
      form.append(field);
    }
    document.body.append(form);
    form.submit();
    return;
  }
  window.location.assign(result.redirect);
}

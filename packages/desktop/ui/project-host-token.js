import { hookPost } from "./api.js";
import { withPhone } from "./git-signin.js";

/** Capture the displayed host with the project; never infer it on submit. */
export function projectHostTokenRequest(project, host, repository, token) {
  return {
    route: `/v1/projects/${encodeURIComponent(project)}/git/host-token`,
    body: { token: token.trim(), expectedRepository: repository, expectedHost: host.apiHost ?? host.domain },
  };
}

export function hostTokenError(error) {
  if (error?.code === "host-changed") return "The project's remote changed. Reopen to review the new host.";
  if (error?.code === "git-checkout-changed") return "The project checkout changed. Reopen to review it.";
  if (error?.code === "no-checkout") return "No checkout of this project on this computer.";
  if (error?.reason === "auth") return "The host refused that token.";
  if (["denied", "timeout", "changed", "cancelled", "no-phone"].includes(error?.reason) && error.message) return error.message;
  return "Could not connect to the host. Check the token and try again.";
}

export function saveProjectToken(computer, project, host, repository, token, press) {
  const { route, body } = projectHostTokenRequest(project, host, repository, token);
  return hookPost(computer, route, { ...body, press });
}

export async function connectProjectHost(computer, project, host, repository, token, show) {
  const result = await withPhone(computer, press => saveProjectToken(computer, project, host, repository, token, press), show);
  if (!result.ok) throw Object.assign(new Error(hostTokenError(result)), { reason: result.reason });
  return result;
}

export function tokenDestinationText(host) {
  return `Sends the token to ${host.apiHost ?? host.domain}`;
}

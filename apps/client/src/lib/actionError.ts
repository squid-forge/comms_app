import { ClientRequestError } from "./api.ts";
import { mediaErrorMessage } from "./mediaErrorMessage.ts";

export function formatUnexpectedActionMessage(
  error: unknown,
  platformOs?: string,
) {
  if (error instanceof ClientRequestError) return error.message;
  const raw = error instanceof Error ? error.message.toLowerCase() : "";
  if (raw.includes("screen capture request failed"))
    return mediaErrorMessage(raw, platformOs);
  if (
    raw.includes("notallowed") ||
    raw.includes("permission") ||
    raw.includes("denied")
  ) {
    return "Permission was denied. Allow access in your system or browser settings, then try again.";
  }
  if (
    raw.includes("capture is unavailable") ||
    raw.includes("storage is unavailable")
  ) {
    return "This action is not available in the current runtime.";
  }
  if (raw.includes("timed out")) {
    return "The action timed out. Check the current state before retrying.";
  }
  return "The action could not be completed. Try again; use diagnostics if the problem continues.";
}

export function isUnavailableRetainedRelationship(error: unknown) {
  return (
    error instanceof ClientRequestError &&
    error.status === 400 &&
    error.diagnosticDetail.includes("contact relationship is not available")
  );
}

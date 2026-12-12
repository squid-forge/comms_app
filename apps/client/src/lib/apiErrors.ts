export function userMessageForRequestFailure({
  path,
  status,
  serverMessage = "",
  timedOut = false,
  networkFailure = false,
}: {
  path: string;
  status?: number;
  serverMessage?: string;
  timedOut?: boolean;
  networkFailure?: boolean;
}) {
  const peerAction =
    /messages|conversation|client\/files|files\/chunks|media-control|media-packets/.test(
      path,
    );
  const normalized = serverMessage.toLowerCase();
  if (timedOut) {
    return peerAction
      ? "The contact did not respond in time. Check the conversation before retrying to avoid a duplicate action."
      : "The app did not respond in time. Retry the connection.";
  }
  if (networkFailure) {
    return "The app connection is unavailable. Retry the connection or restart the app.";
  }
  if (status === 401) {
    return "Your session is no longer valid. Retry the connection to start a fresh session.";
  }
  if (
    status === 429 &&
    normalized.includes("the app is busy with other transfers or history work")
  ) {
    return "The app is busy. Try again in a moment.";
  }
  if (normalized.includes("verify the active peer")) {
    return "Open Contacts and verify this contact's identity before continuing.";
  }
  if (
    status === 503 ||
    normalized.includes("failed to contact peer") ||
    normalized.includes("peer rejected") ||
    normalized.includes("peer capsule")
  ) {
    return "The contact is unavailable. Check that both devices are online and the contact is verified.";
  }
  if (normalized.includes("both apps must support recipient approval")) {
    return "Update both apps and exchange fresh handshake links to send files.";
  }
  if (normalized.includes("predates recipient approval")) {
    return "Select the original file again to send a new offer.";
  }
  if (normalized.includes("recipient has not approved this file")) {
    return "Wait for the recipient to approve this file before continuing.";
  }
  if (normalized.includes("session file memory is full")) {
    return "Session file memory is full. Remove an open file or choose encrypted storage.";
  }
  if (normalized.includes("selected history is too large")) {
    return "The selected history is too large. Try saving the current conversation or identity only.";
  }
  if (normalized.includes("checkpoint could not be opened or saved")) {
    return "Check that the OS credential store is unlocked and that the device has free disk space.";
  }
  if (
    normalized.includes("saved session or history position has changed") ||
    normalized.includes("saved session changed before replacement")
  ) {
    return "The saved session changed. Reopen Settings to load the new checkpoint.";
  }
  if (
    normalized.includes("active conversation changed before saving history")
  ) {
    return "The conversation changed. Return to the conversation you want to save and try again.";
  }
  if (status === 403) {
    return "Your connection is no longer authorized. Retry the connection or restart the app.";
  }
  if (
    normalized.includes("unsupported") ||
    normalized.includes("incompatible")
  ) {
    return "The contact's app version does not support this action.";
  }
  if (
    normalized.includes("configure a peer") ||
    normalized.includes("save a trusted peer")
  ) {
    return "Open Contacts and add a contact before using this action.";
  }
  if (normalized.includes("gpg recipient")) {
    return "Encrypted saving is not configured for this app.";
  }
  if (normalized.includes("receive cache quota")) {
    return "Received-file storage is full. Remove completed local copies and try again.";
  }
  if (
    normalized.includes("another client window") ||
    normalized.includes("another client")
  ) {
    return "This presentation or transfer is active in another app window.";
  }
  if (
    status === 400 &&
    path.includes("peer-link") &&
    normalized.includes("own handshake link")
  ) {
    return "This pairing link belongs to your app. Use the link from your contact's app.";
  }
  if (status === 400 && path.includes("peer-link")) {
    if (normalized.includes("peer capsule relay address is required")) {
      return "The other device shared its link before the relay connected. Have it reopen Add contact and share a fresh link.";
    }
    return "The pairing link is invalid or expired. Ask your contact for a new link.";
  }
  if (status === 400 && path.includes("identity")) {
    return "Enter a valid display name and try again.";
  }
  if (status === 400 && path.includes("media")) {
    return "This action is unavailable at this stage of the presentation.";
  }
  if (status === 400 && path.includes("files")) {
    return "The file action could not be completed. Check the file and try again.";
  }
  if (status === 507) {
    return "The file could not be prepared. Free storage space, check the save folder, then resume.";
  }
  if (status !== undefined && status >= 500) {
    return "The app could not complete the request. Try again or restart the app.";
  }
  if (status === 400) {
    return "This action could not be completed. Refresh the app and try again.";
  }
  return status
    ? `The request could not be completed (${status}).`
    : "The request could not be completed.";
}

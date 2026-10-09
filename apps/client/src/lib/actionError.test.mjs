import assert from "node:assert/strict";
import test from "node:test";
import {
  formatUnexpectedActionMessage,
  isUnavailableRetainedRelationship,
} from "./actionError.ts";
import { ClientRequestError } from "./api.ts";

test("unexpected action errors become bounded user guidance", () => {
  assert.equal(
    formatUnexpectedActionMessage(
      new ClientRequestError("safe request message", "private detail", 400),
    ),
    "safe request message",
  );
  assert.match(
    formatUnexpectedActionMessage(
      new Error("screen capture request failed: NotAllowedError"),
      "linux",
    ),
    /system picker/u,
  );
  assert.match(
    formatUnexpectedActionMessage(new Error("permission denied")),
    /Permission/u,
  );
  assert.match(
    formatUnexpectedActionMessage(new Error("capture is unavailable")),
    /not supported on this device/u,
  );
  assert.match(
    formatUnexpectedActionMessage(new Error("timed out")),
    /timed out/u,
  );
  assert.doesNotMatch(
    formatUnexpectedActionMessage(new Error("private secret")),
    /secret/u,
  );
});

test("only a missing retained relationship triggers legacy contact recovery", () => {
  const missing = new ClientRequestError(
    "rejected",
    "POST /api/client/active-peer returned 400: contact relationship is not available",
    400,
  );
  assert.equal(isUnavailableRetainedRelationship(missing), true);
  assert.equal(
    isUnavailableRetainedRelationship(
      new ClientRequestError("rejected", missing.diagnosticDetail, 503),
    ),
    false,
  );
  assert.equal(
    isUnavailableRetainedRelationship(new Error("not available")),
    false,
  );
});

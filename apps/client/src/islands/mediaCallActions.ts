import { emptyRemoteShareView } from "../lib/mediaProfiles.js";
import { MediaSessionPipeline } from "./mediaSession.js";

export abstract class MediaCallActionsPipeline extends MediaSessionPipeline {
  async invite() {
    this.ensurePeer();
    await this.ensureMediaSession();
    if (
      this.outgoingInviteId ||
      this.acceptedSessionId ||
      this.pendingIncomingSessionId
    )
      return;
    const requestedSession = this.sessionId;
    this.remotePublishing = false;
    this.outgoingInviteId = requestedSession;
    this.persistCallSession("inviting");
    this.setState({ callState: "inviting" });
    try {
      await this.sendControl("invite", null, requestedSession);
    } catch (error) {
      if (this.outgoingInviteId === requestedSession) {
        this.outgoingInviteId = "";
        this.sessionId = this.pendingIncomingSessionId;
        this.persistCallSession(this.sessionId ? "incoming" : "idle");
        this.setState({ callState: this.sessionId ? "incoming" : "idle" });
      }
      throw error;
    }
  }

  async accept(sessionId?: string) {
    if (this.acceptedSessionId || this.outgoingInviteId) {
      throw new Error("end the current presentation before answering another");
    }
    const previousSessionId = this.sessionId;
    const acceptedSessionId =
      sessionId || this.pendingIncomingSessionId || previousSessionId;
    if (!acceptedSessionId) throw new Error("no presentation invite to answer");
    this.sessionId = acceptedSessionId;
    this.acceptedSessionId = acceptedSessionId;
    this.resetRemoteForSession();
    try {
      await this.sendControl("accept", null, acceptedSessionId);
    } catch (error) {
      if (this.acceptedSessionId === acceptedSessionId) {
        this.sessionId = previousSessionId;
        this.acceptedSessionId = "";
        this.persistCallSession("incoming");
      }
      throw error;
    }
    if (this.acceptedSessionId !== acceptedSessionId) return;
    this.dropRingingInvite(acceptedSessionId);
    this.persistCallSession("connected");
    this.setState({
      callState: "connected",
      incoming: [...this.ringingInvites],
      lastError: "",
    });
  }

  async decline(sessionId?: string) {
    const declinedSessionId =
      sessionId || this.pendingIncomingSessionId || this.sessionId;
    if (declinedSessionId)
      await this.sendControl("decline", null, declinedSessionId);
    const wasRinging = this.dropRingingInvite(declinedSessionId);
    if (!wasRinging) {
      if (this.sessionId !== declinedSessionId) return;
      this.sessionId = "";
      this.acceptedSessionId = "";
      this.pendingIncomingSessionId = "";
      this.remotePublishing = false;
      this.clearCallSession();
      this.setState({
        callState: this.ringingInvites.length ? "incoming" : "idle",
        incoming: [...this.ringingInvites],
        ...emptyRemoteShareView(),
        lastError: "",
      });
      return;
    }
    if (this.acceptedSessionId || this.outgoingInviteId) {
      this.setState({ incoming: [...this.ringingInvites] });
      return;
    }
    if (!this.ringingInvites.length) {
      this.sessionId = "";
      this.pendingIncomingSessionId = "";
      this.clearCallSession();
      this.setState({ callState: "idle", incoming: [], lastError: "" });
      return;
    }
    this.sessionId = this.pendingIncomingSessionId;
    this.persistCallSession("incoming");
    this.setState({
      callState: "incoming",
      incoming: [...this.ringingInvites],
      lastError: "",
    });
  }

  async hangup() {
    const endedSessionId = this.sessionId;
    this.remotePublishing = false;
    this.stopCapture();
    this.packetAssembler.clear();
    this.resetRemoteSource();
    this.sessionId = "";
    this.acceptedSessionId = "";
    this.outgoingInviteId = "";
    // Ending the live call keeps other callers ringing.
    this.pendingIncomingSessionId = this.ringingInvites[0]?.sessionId ?? "";
    this.sessionId = this.pendingIncomingSessionId;
    if (this.pendingIncomingSessionId) this.persistCallSession("incoming");
    else this.clearCallSession();
    this.setState({
      callState: this.ringingInvites.length ? "incoming" : "idle",
      incoming: [...this.ringingInvites],
      screenEnabled: false,
      cameraEnabled: false,
      micEnabled: false,
      systemAudioEnabled: false,
      localStream: null,
      ...emptyRemoteShareView(),
      lastError: "",
    });
    // Close locally before waiting for notification. A late response owns no
    // state in a replacement session, and late packets are no longer admitted.
    if (endedSessionId) await this.sendControl("hangup", null, endedSessionId);
  }
}

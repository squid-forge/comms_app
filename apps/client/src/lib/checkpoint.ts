export type HistorySelection = "none" | "active" | "all";

interface CheckpointSummary {
  revision: string;
  savedAt: string;
  displayName: string;
  contacts: { nickname: string; fingerprint: string; messageCount: number }[];
  /** The saved identity and history are sealed under a user passphrase. */
  passphraseProtected?: boolean;
}

export interface CheckpointStatus {
  available: boolean;
  replacementRevision: string;
  replacementPassphraseProtected?: boolean;
  historyAvailable?: boolean;
  checkpoint: CheckpointSummary | null;
}

export interface ArchivedHistory {
  messages: {
    direction: string;
    timestamp: string;
    author: string;
    text: string;
  }[];
  nextBefore: number | null;
}

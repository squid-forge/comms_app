export type HistorySelection = "none" | "active" | "all";

interface CheckpointSummary {
  revision: string;
  savedAt: string;
  displayName: string;
  contacts: { nickname: string; fingerprint: string; messageCount: number }[];
}

export interface CheckpointStatus {
  available: boolean;
  replacementRevision: string;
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

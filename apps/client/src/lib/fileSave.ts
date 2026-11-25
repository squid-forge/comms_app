export type FileSaveMode = "plaintext" | "gpg";

export interface FileSaveOptions {
  mode: FileSaveMode;
  gpgFingerprint: string;
}

interface BrowserWritableFile {
  write: (chunk: Uint8Array) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

interface BrowserFileHandle {
  createWritable: () => Promise<BrowserWritableFile>;
}

export type BrowserSavePicker = (options: {
  suggestedName: string;
  types: Array<{
    description: string;
    accept: Record<string, string[]>;
  }>;
}) => Promise<BrowserFileHandle>;

export type BrowserSaveSelection =
  | { status: "unsupported" | "cancelled" }
  | { status: "selected"; sink: FileChunkSink };

export interface FileChunkSink {
  write: (chunk: Uint8Array) => Promise<void>;
  finish: () => Promise<void>;
  abort: () => Promise<void>;
}

export function normalizeGpgFingerprint(value: string): string {
  const compact = value.replace(/\s/gu, "").toUpperCase();
  return /^(?:[0-9A-F]{40}|[0-9A-F]{64})$/u.test(compact) ? compact : "";
}

export function encryptedFileName(fileName: string): string {
  return `${fileName || "received-file"}.gpg`;
}

export async function chooseBrowserSaveFile(
  fileName: string,
  mimeType: string,
  picker: BrowserSavePicker | null = browserSavePicker(),
): Promise<BrowserSaveSelection> {
  if (!picker) return { status: "unsupported" };
  let handle: BrowserFileHandle;
  try {
    handle = await picker({
      suggestedName: safeBrowserFileName(fileName),
      types: [
        {
          description: "Received file",
          accept: {
            [safeMimeType(mimeType)]: browserExtensions(fileName),
          },
        },
      ],
    });
  } catch (error) {
    if (isAbortError(error)) return { status: "cancelled" };
    throw error;
  }

  let writable: Promise<BrowserWritableFile> | null = null;
  const open = () => (writable ??= handle.createWritable());
  return {
    status: "selected",
    sink: {
      write: async (chunk) => (await open()).write(chunk),
      finish: async () => {
        await (await open()).close();
        writable = null;
      },
      abort: async () => {
        const opened = writable;
        writable = null;
        const output = await opened?.catch(() => null);
        if (output) await output.abort();
      },
    },
  };
}

export function safeBrowserFileName(value: string): string {
  const cleaned = [...value]
    .map((character) =>
      character.charCodeAt(0) <= 0x1f || /[/\\:]/u.test(character)
        ? "_"
        : character,
    )
    .join("")
    .trim()
    .replace(/^\.+|\.+$/gu, "")
    .slice(0, 180);
  return cleaned || "secure-comms-file";
}

export function supportsBrowserSavePicker(): boolean {
  return browserSavePicker() !== null;
}

function browserSavePicker(): BrowserSavePicker | null {
  const picker = (
    globalThis as typeof globalThis & {
      showSaveFilePicker?: BrowserSavePicker;
    }
  ).showSaveFilePicker;
  return typeof picker === "function" ? picker.bind(globalThis) : null;
}

function safeMimeType(value: string): string {
  return /^[A-Za-z0-9.+_-]{1,64}\/[A-Za-z0-9.+_-]{1,64}$/u.test(value)
    ? value
    : "application/octet-stream";
}

function browserExtensions(fileName: string): string[] {
  const extension = fileName.split(".").pop()?.toLowerCase() || "";
  return /^[a-z0-9]{1,16}$/u.test(extension) ? [`.${extension}`] : [];
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

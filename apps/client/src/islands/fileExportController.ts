import {
  ClientRequestError,
  localFileRequestHeaders,
  streamFileDownload,
} from "../lib/api.js";
import { chooseBrowserSaveFile, type FileChunkSink } from "../lib/fileSave.js";
import type { PlatformInfo } from "../lib/types.js";
import { exportFileToAndroidDirectory } from "../platform/tauri.js";

const MAX_BUFFERED_BROWSER_EXPORT_BYTES = 64 * 1024 * 1024;

export interface UserFileExport {
  destination: "android" | "browser";
  save: (downloadUrl: string) => Promise<void>;
  abort: () => Promise<void>;
}

interface FileExportControllerOptions {
  getPlatform: () => PlatformInfo | null;
  downloadBlob: (path: string) => Promise<Blob>;
}

export class FileExportController {
  constructor(private readonly options: FileExportControllerOptions) {}

  async choose(
    fileName: string,
    mimeType: string,
    expectedBytes = 0,
  ): Promise<UserFileExport | null> {
    const platform = this.options.getPlatform();
    if (platform?.storage.directoryScoped) {
      return {
        destination: "android",
        save: async (downloadUrl) => {
          await exportFileToAndroidDirectory(
            downloadUrl,
            fileName,
            mimeType,
            await localFileRequestHeaders(),
          );
        },
        abort: async () => {},
      };
    }

    const browser = await chooseBrowserSaveFile(fileName, mimeType);
    if (browser.status === "cancelled") return null;
    if (browser.status === "selected")
      return streamTarget("browser", browser.sink);
    if (expectedBytes > MAX_BUFFERED_BROWSER_EXPORT_BYTES) {
      throw new Error(
        "This browser cannot stream to a Save As destination. Use the Android app or a browser with the File System Access API for files larger than 64 MiB.",
      );
    }
    return this.bufferedBrowserTarget(fileName);
  }

  private bufferedBrowserTarget(fileName: string): UserFileExport {
    return {
      destination: "browser",
      save: async (downloadUrl) => {
        const blob = await this.options.downloadBlob(downloadUrl);
        if (blob.size > MAX_BUFFERED_BROWSER_EXPORT_BYTES) {
          throw new Error(
            "The downloaded file exceeds the 64 MiB buffered-browser save limit.",
          );
        }
        const objectUrl = URL.createObjectURL(blob);
        try {
          const link = document.createElement("a");
          link.href = objectUrl;
          link.download = fileName;
          link.rel = "noopener";
          document.body.append(link);
          link.click();
          link.remove();
        } finally {
          // Keep the object URL alive long enough for browsers that begin the
          // download asynchronously after the synthetic click.
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
        }
      },
      abort: async () => {},
    };
  }
}

function streamTarget(
  destination: UserFileExport["destination"],
  sink: FileChunkSink,
): UserFileExport {
  let active = true;
  const abort = async () => {
    if (!active) return;
    active = false;
    await sink.abort();
  };
  return {
    destination,
    save: async (downloadUrl) => {
      if (!active)
        throw new Error("The save destination is no longer available.");
      try {
        await streamFileDownload(downloadUrl, (chunk) => sink.write(chunk));
        await sink.finish();
        active = false;
      } catch (error) {
        try {
          await abort();
        } catch (abortError) {
          throw new ClientRequestError(
            "The file could not be saved, and the incomplete copy could not be removed. Check the save folder.",
            `${error instanceof Error ? error.message : String(error)}; cleanup: ${abortError instanceof Error ? abortError.message : String(abortError)}`,
          );
        }
        throw error;
      }
    },
    abort,
  };
}

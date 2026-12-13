import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RecordingRecord } from "../worker/core.js";
import { parseRecordingId, type RecordingId } from "./recording-id.js";

/** What one recording's file holds; never the job or the bot account session. */
export interface StoredRecording {
  record: RecordingRecord;
  /** sha256 of the recording's callback token, in hex; the token itself is never stored. */
  tokenHash: string;
  /** When the recorder core asked to be woken up next, as a Durable Object alarm. */
  alarmAt?: number;
}

const FILE_SUFFIX = ".json";

/** Checks the fields the service relies on, so a stray or hand-edited file stops the boot instead of a recording later. */
function isStoredRecording(id: RecordingId, v: unknown): v is StoredRecording {
  return (
    typeof v === "object" && v !== null &&
    "tokenHash" in v && typeof v.tokenHash === "string" && /^[0-9a-f]{64}$/.test(v.tokenHash) &&
    "record" in v && typeof v.record === "object" && v.record !== null && "id" in v.record && v.record.id === id
  );
}

function parseStored(id: RecordingId, text: string): StoredRecording {
  const value: unknown = JSON.parse(text);
  if (!isStoredRecording(id, value)) throw new Error(`state file ${id}${FILE_SUFFIX} is not a recording of this recorder`);
  return value;
}

/**
 * One JSON file per recording in a directory. Reads come from memory, so the recorder core's load-then-save steps
 * never yield to another request between them (as with Durable Object storage); every change is then written to
 * disk in order, through a temporary file and a rename so a crash never leaves half a file.
 */
export class FileStateStore {
  private readonly writes = new Map<RecordingId, Promise<void>>();

  private constructor(
    private readonly dir: string,
    private readonly entries: Map<RecordingId, StoredRecording>,
  ) {}

  static async open(dir: string): Promise<FileStateStore> {
    await mkdir(dir, { recursive: true });
    const entries = new Map<RecordingId, StoredRecording>();
    for (const name of await readdir(dir)) {
      // Anything else, like the temporary file of an interrupted write, is not a recording.
      const id = name.endsWith(FILE_SUFFIX) ? parseRecordingId(name.slice(0, -FILE_SUFFIX.length)) : undefined;
      if (id) entries.set(id, parseStored(id, await readFile(join(dir, name), "utf8")));
    }
    return new FileStateStore(dir, entries);
  }

  get(id: RecordingId): StoredRecording | undefined {
    return structuredClone(this.entries.get(id));
  }

  all(): { id: RecordingId; stored: StoredRecording }[] {
    return [...this.entries].map(([id, stored]) => ({ id, stored: structuredClone(stored) }));
  }

  /** Changes memory at once; the promise settles when the file is written. */
  put(id: RecordingId, value: StoredRecording): Promise<void> {
    this.entries.set(id, structuredClone(value));
    return this.persist(id);
  }

  delete(id: RecordingId): Promise<void> {
    this.entries.delete(id);
    return this.persist(id);
  }

  private persist(id: RecordingId): Promise<void> {
    // A failed earlier write already rejected its own caller; this write still goes out after it.
    const previous = (this.writes.get(id) ?? Promise.resolve()).catch(() => undefined);
    const write = previous.then(() => this.flush(id));
    this.writes.set(id, write);
    const forget = () => {
      if (this.writes.get(id) === write) this.writes.delete(id);
    };
    write.then(forget, forget);
    return write;
  }

  /** Writes what memory holds now, so a queued write never puts back an older value. */
  private async flush(id: RecordingId): Promise<void> {
    const path = join(this.dir, `${id}${FILE_SUFFIX}`);
    const value = this.entries.get(id);
    if (!value) {
      await rm(path, { force: true });
      return;
    }
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
    await rename(tmp, path);
  }
}

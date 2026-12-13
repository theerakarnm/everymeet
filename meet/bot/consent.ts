import { VISIBLE_TEXT, type RecordingJob } from "../../src/meet/protocol.js";

/** Always posted first in the Meet chat right after the bot is let in (consent / PDPA); a start's own text never replaces it. */
export const CONSENT_MESSAGE =
  "🔴 บอทนี้กำลังบันทึกเสียงการประชุมเพื่อจัดทำบันทึกการประชุม (This call is being recorded to write meeting minutes.)";

/** What to post, and the text whose presence in the chat shows that it was posted. */
export interface ConsentNotice {
  text: string;
  probe: string;
}

/** The default is looked for by its English part, which Meet shows unchanged. */
const DEFAULT_NOTICE: ConsentNotice = { text: CONSENT_MESSAGE, probe: "This call is being recorded" };

/** Meet wraps and re-renders long chat lines, so a start's own text is probed by this many leading code points only. */
const PROBE_CODE_POINTS = 40;

/** The default notice, then the start's own text as an extra line unless the default already shows its probe. */
export function consentNotices(job: Pick<RecordingJob, "consentMessage">): ConsentNotice[] {
  // Text nobody can see (blanks, zero-width characters) is no extra line, so only the default is posted.
  if (job.consentMessage === undefined || !VISIBLE_TEXT.test(job.consentMessage)) return [DEFAULT_NOTICE];
  const custom = job.consentMessage.trim();
  // The default would satisfy this probe, so a second post adds nothing.
  // Array.from keeps surrogate pairs (emoji) whole.
  const probe = Array.from(custom).slice(0, PROBE_CODE_POINTS).join("");
  if (DEFAULT_NOTICE.text.includes(probe)) return [DEFAULT_NOTICE];
  return [DEFAULT_NOTICE, { text: custom, probe }];
}

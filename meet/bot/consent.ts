import type { RecordingJob } from "../../src/meet/protocol.js";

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

/** The default notice, then the start's own text as an extra line unless the default already shows it. */
export function consentNotices(job: Pick<RecordingJob, "consentMessage">): ConsentNotice[] {
  const custom = job.consentMessage?.trim();
  // The default would satisfy this probe, so a second post adds nothing.
  if (!custom || DEFAULT_NOTICE.text.includes(custom)) return [DEFAULT_NOTICE];
  return [DEFAULT_NOTICE, { text: custom, probe: custom }];
}

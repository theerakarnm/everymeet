import type { RecordingJob } from "../../src/meet/protocol.js";

/** Posted in the Meet chat right after the bot is let in (consent / PDPA), unless the start asked for its own text. */
export const CONSENT_MESSAGE =
  "🔴 บอทนี้กำลังบันทึกเสียงการประชุมเพื่อจัดทำบันทึกการประชุม (This call is being recorded to write meeting minutes.)";

/** What to post, and the text whose presence in the chat shows that it was posted. */
export interface ConsentNotice {
  text: string;
  probe: string;
}

/** The start's own notice is looked for as a whole; the default by its English part, which Meet shows unchanged. */
export function consentNotice(job: Pick<RecordingJob, "consentMessage">): ConsentNotice {
  if (job.consentMessage) return { text: job.consentMessage, probe: job.consentMessage };
  return { text: CONSENT_MESSAGE, probe: "This call is being recorded" };
}

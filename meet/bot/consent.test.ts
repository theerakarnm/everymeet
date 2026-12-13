import { test } from "node:test";
import assert from "node:assert/strict";
import { CONSENT_MESSAGE, consentNotices } from "./consent.js";

test("without its own text only the Thai/English default is posted", () => {
  const notices = consentNotices({});
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, CONSENT_MESSAGE);
  assert.ok(notices[0].text.includes(notices[0].probe));
});

test("the start's own text is posted after the default and never replaces it", () => {
  const notices = consentNotices({ consentMessage: "  บันทึกเสียงเพื่อทำรายงานการประชุม " });
  assert.equal(notices.length, 2);
  assert.equal(notices[0].text, CONSENT_MESSAGE);
  assert.deepEqual(notices[1], { text: "บันทึกเสียงเพื่อทำรายงานการประชุม", probe: "บันทึกเสียงเพื่อทำรายงานการประชุม" });
});

test("own text already inside the default is not posted twice", () => {
  const notices = consentNotices({ consentMessage: "This call is being recorded" });
  assert.deepEqual(notices.map((n) => n.text), [CONSENT_MESSAGE]);
});

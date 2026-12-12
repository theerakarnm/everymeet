import { test } from "node:test";
import assert from "node:assert/strict";
import { CONSENT_MESSAGE, consentNotice } from "./consent.js";

test("the start's own notice replaces the default text and is what the chat is checked for", () => {
  assert.deepEqual(consentNotice({ consentMessage: "บันทึกเสียงเพื่อทำรายงานการประชุม" }), {
    text: "บันทึกเสียงเพื่อทำรายงานการประชุม",
    probe: "บันทึกเสียงเพื่อทำรายงานการประชุม",
  });
});

test("without its own notice the bot posts the Thai/English default", () => {
  const notice = consentNotice({});
  assert.equal(notice.text, CONSENT_MESSAGE);
  assert.ok(notice.text.includes(notice.probe));
});

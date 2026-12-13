import { test } from "node:test";
import assert from "node:assert/strict";
import { CONSENT_MESSAGE, consentNotices } from "./consent.js";

test("without its own text only the Thai/English default is posted", () => {
  const notices = consentNotices({});
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, CONSENT_MESSAGE);
  assert.ok(notices[0].text.includes(notices[0].probe));
});

test("own text nobody can see falls back to the default alone", () => {
  const notices = consentNotices({ consentMessage: "  \u200b " });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, CONSENT_MESSAGE);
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

test("a long own text is probed by its first 40 code points and posted whole", () => {
  const text = `${"ก".repeat(39)}😀${"ข".repeat(30)}`;
  const own = consentNotices({ consentMessage: ` ${text} ` })[1];
  assert.equal(own.text, text);
  assert.equal(own.probe, `${"ก".repeat(39)}😀`);
  assert.equal(Array.from(own.probe).length, 40);
});

test("own text whose first 40 code points are in the default is not posted twice", () => {
  const prefix = Array.from(CONSENT_MESSAGE).slice(5, 45).join("");
  const notices = consentNotices({ consentMessage: `${prefix} plus an extra tail that is not in the default` });
  assert.deepEqual(notices.map((n) => n.text), [CONSENT_MESSAGE]);
});

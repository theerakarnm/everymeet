import { test } from "node:test";
import assert from "node:assert/strict";
import "../test/setup.js";
import { minutesMail, notRecordedMail } from "./messages.js";

test("the minutes email carries the short summary and the note, in text and HTML, and no PIN or playback link", () => {
  const m = minutesMail({
    title: "Weekly <standup>",
    startedAt: Date.UTC(2026, 10, 23, 3, 0),
    seconds: 3720,
    startedBy: "alice@planthia.test",
    endReason: "การประชุม Google Meet จบแล้ว",
    shortSummary: "**ภาพรวม:** วางแผน sprint",
    note: "ถอดเสียงไม่สำเร็จ 1 จาก 4 ช่วง",
  });
  assert.equal(m.subject, "สรุปการประชุม - Weekly <standup>");
  for (const part of ["**ภาพรวม:** วางแผน sprint", "1 ชม. 2 นาที", "⚠️ ถอดเสียงไม่สำเร็จ", "alice@planthia.test"]) {
    assert.ok(m.text.includes(part), part);
  }
  assert.match(m.html, /<strong>ภาพรวม:<\/strong> วางแผน sprint/);
  assert.ok(!m.text.includes("PIN") && !m.html.includes("/m/"), "no playback page to point to");
  assert.ok(m.html.includes("Weekly &lt;standup&gt;"), "titles are escaped in HTML");
  assert.ok(!m.html.includes("<standup>"));
});

test("failure emails say why in Thai", () => {
  const expired = notRecordedMail({ title: "t", code: "abc-defg-hij", end: { reason: "auth_expired", leftCleanly: true } });
  assert.match(expired.text, /หมดอายุการเข้าสู่ระบบ.*npm run meet:login/);
  assert.match(notRecordedMail({ title: "t", code: "abc-defg-hij", end: { reason: "not_admitted", leftCleanly: true } }).text, /ภายใน 15 นาที/);
  const full = notRecordedMail({ title: "t", code: "abc-defg-hij", end: { reason: "crashed", detail: "container start failed: no instance", leftCleanly: false } });
  assert.match(full.text, /สูงสุด 2 ห้อง/);
  assert.match(notRecordedMail({ title: "t", code: "abc-defg-hij" }).text, /หยุดทำงานโดยไม่คาดคิด/);
});

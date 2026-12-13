import { z } from "zod";
import { config } from "../config.js";
import { CONSENT_MESSAGE_MAX } from "../meet/protocol.js";

/** The languages minutes can be written in, as BCP-47 tags; the API accepts exactly these. */
export const LANGUAGE_TAGS = [
  "th", "en", "ja", "ko", "zh", "zh-Hant", "vi", "id", "ms", "lo", "km", "my", "hi", "de", "fr", "es", "pt", "it", "nl",
] as const;
export type Language = (typeof LANGUAGE_TAGS)[number];

/** The English name the summary prompt uses for each language; the caller's tag itself never reaches a prompt. */
export const LANGUAGE_NAMES: Record<Language, string> = {
  th: "Thai",
  en: "English",
  ja: "Japanese",
  ko: "Korean",
  zh: "Simplified Chinese",
  "zh-Hant": "Traditional Chinese",
  vi: "Vietnamese",
  id: "Indonesian",
  ms: "Malay",
  lo: "Lao",
  km: "Khmer",
  my: "Burmese",
  hi: "Hindi",
  de: "German",
  fr: "French",
  es: "Spanish",
  pt: "Portuguese",
  it: "Italian",
  nl: "Dutch",
};

/** basic: a shorter full summary (overview, decisions, action items); detailed: every section. */
export const SUMMARY_LEVELS = ["basic", "detailed"] as const;
export type SummaryLevel = (typeof SUMMARY_LEVELS)[number];

export const SUMMARY_INSTRUCTIONS_MAX = 2000;

/** Every control character, line breaks included: a chat notice is one line. */
const ANY_CONTROL = /[\u0000-\u001F\u007F]+/g;

/** A character that shows in a chat: not whitespace, not a control or format character such as a zero-width space. */
const VISIBLE = /[^\s\p{Cc}\p{Cf}]/u;

/** Control characters other than tab and line breaks. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** The per-recording fields of a start request, checked where the request enters. */
export const optionFields = {
  language: z.enum(LANGUAGE_TAGS).default("th"),
  summaryLevel: z.enum(SUMMARY_LEVELS).default("detailed"),
  summaryInstructions: z
    .string()
    .transform((s) => s.replace(CONTROL, "").trim())
    .pipe(z.string().min(1).max(SUMMARY_INSTRUCTIONS_MAX))
    .optional(),
  consentMessage: z
    .string()
    .transform((s) => s.replace(ANY_CONTROL, " ").trim())
    // A notice nobody can see is no notice: it would leave the Meet call without one.
    .pipe(z.string().max(CONSENT_MESSAGE_MAX).regex(VISIBLE, "must hold visible text"))
    .optional(),
  maxDurationMin: z
    .number()
    .int()
    .min(1)
    .refine((n) => n <= config().MEET_MAX_DURATION_MIN, { error: () => `must be at most ${config().MEET_MAX_DURATION_MIN} (MEET_MAX_DURATION_MIN)` })
    .optional(),
};

/** How one recording is made and summarized; stored with its API owner. */
export interface RecordingOptions {
  language: Language;
  summaryLevel: SummaryLevel;
  /** The caller's wishes for the minutes; never logged, never in an answer or a webhook. */
  summaryInstructions?: string;
  /** Posted in the Meet chat after the default recording notice, never instead of it. */
  consentMessage?: string;
  /** The hard limit of this recording: the request's, else MEET_MAX_DURATION_MIN at the start. */
  maxDurationMin: number;
}

/** A recording's options; recordings of older builds have none and get today's defaults. */
export const optionsOf = (api: { options?: RecordingOptions } | undefined): RecordingOptions =>
  api?.options ?? { language: "th", summaryLevel: "detailed", maxDurationMin: config().MEET_MAX_DURATION_MIN };

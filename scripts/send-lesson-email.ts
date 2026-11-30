/**
 * Twice-weekly lesson email (PM2 "lesson-email", Tue + Fri 04:00 UTC = 07:00 Nairobi).
 *
 * Each opted-in learner gets their next lesson in the language they enrolled in first:
 * a preview of up to 6 phrases from its exercises plus a "Start this lesson" link.
 * The lesson advances by one per email (so the same lesson is never sent twice) and
 * skips lessons the learner has already completed.
 *
 * Usage: npx tsx scripts/send-lesson-email.ts [--dry-run] [--only-admins] [--force]
 *   --dry-run      write each email to /tmp/lesson-email-<userId>.html instead of sending
 *   --only-admins  only users whose email is in ADMIN_EMAILS, and nothing is logged, so a test
 *                  send doesn't move their course on or block the next scheduled email
 *   --force        send even if it isn't Tuesday/Friday or one was sent in the last 2 days
 */
import dotenv from "dotenv";
dotenv.config({ path: ".env" });
dotenv.config({ path: ".env.local", override: true });

import fs from "fs";
import nodemailer from "nodemailer";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { buildLessonEmail, makeUnsubscribeUrl, type LessonPhrase } from "../src/lib/emailTemplates";

const DRY_RUN = process.argv.includes("--dry-run");
const ONLY_ADMINS = process.argv.includes("--only-admins");
const FORCE = process.argv.includes("--force");
const EMAIL_TYPE = "lesson_email";
const STAGES = ["BEGINNER", "ELEMENTARY", "INTERMEDIATE", "ADVANCED"];
const MAX_PHRASES = 6;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT ?? 587),
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});
const appUrl = (process.env.NEXTAUTH_URL ?? "https://dialect.wambugumartin.com").replace(/\/$/, "");

type Json = Record<string, unknown>;

/** Phrase/meaning pairs a learner can read in an email, from whatever exercise types the lesson has. */
function phrasesFrom(type: string, data: Json): LessonPhrase[] {
  const audio = typeof data.promptAudio === "string" ? `${appUrl}${data.promptAudio}` : undefined;
  switch (type) {
    case "MATCH_PAIRS":
      return ((data.pairs as Json[] | undefined) ?? []).map((p) => ({ phrase: String(p.left), meaning: String(p.right) }));
    case "MULTIPLE_CHOICE_TRANSLATE": {
      const correct = ((data.options as Json[] | undefined) ?? []).find((o) => o.isCorrect);
      return typeof data.prompt === "string" && correct ? [{ phrase: data.prompt, meaning: String(correct.text), audioUrl: audio }] : [];
    }
    case "TRANSLATE_INPUT": {
      const answer = ((data.acceptedAnswers as string[] | undefined) ?? [])[0];
      const prompt = typeof data.prompt === "string" ? data.prompt.replace(/\s*\(in [^)]*\)\s*$/i, "") : "";
      return answer && prompt ? [{ phrase: answer, meaning: prompt, audioUrl: audio }] : [];
    }
    case "WORD_ARRANGE": {
      const tokens = new Map(((data.wordTokens as Json[] | undefined) ?? []).map((t) => [String(t.id), String(t.text)]));
      const phrase = ((data.correctOrder as string[] | undefined) ?? []).map((id) => tokens.get(id) ?? "").join(" ").trim();
      const meaning = /'([^']+)'/.exec(String(data.instruction ?? ""))?.[1];
      return phrase && meaning ? [{ phrase, meaning }] : [];
    }
    default:
      return [];
  }
}

function introText(introContent: unknown): string | undefined {
  if (!Array.isArray(introContent)) return undefined;
  const first = introContent.find((s) => s && typeof (s as Json).text === "string") as Json | undefined;
  return first ? String(first.text).slice(0, 400) : undefined;
}

async function main() {
  // PM2 also runs a cron app once when it is registered: only real sends on lesson days.
  const lessonDay = [2, 5].includes(new Date().getUTCDay());
  if (!lessonDay && !DRY_RUN && !ONLY_ADMINS && !FORCE) {
    console.log("Not a lesson day (Tuesday/Friday UTC); nothing sent.");
    return;
  }
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  const admins = (process.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (ONLY_ADMINS && admins.length === 0) throw new Error("--only-admins needs ADMIN_EMAILS");
  if (!DRY_RUN && !process.env.SMTP_HOST) throw new Error("SMTP_HOST is not set");

  const users = await prisma.user.findMany({
    where: {
      emailOptOut: false,
      email: { not: "" },
      userLanguages: { some: {} },
      ...(ONLY_ADMINS ? { email: { in: admins, mode: "insensitive" } } : {}),
    },
    select: {
      id: true, email: true, name: true,
      userLanguages: { take: 1, orderBy: { enrolledAt: "asc" }, include: { language: true } },
      lessonResults: { select: { lessonId: true } },
      emailLogs: { where: { type: EMAIL_TYPE }, select: { sentAt: true } },
    },
  });

  const from = process.env.SMTP_FROM ?? "Local Dialect <noreply@wambugumartin.com>";
  let sent = 0, skipped = 0, errors = 0;

  for (const user of users) {
    const enrolment = user.userLanguages[0];
    if (!enrolment) { skipped++; continue; }
    if (!FORCE && user.emailLogs.some((l) => l.sentAt > twoDaysAgo)) { skipped++; continue; }

    // The course in order, from the stage the learner was placed into.
    const fromStage = STAGES.indexOf(enrolment.unlockedStage);
    const lessons = await prisma.lesson.findMany({
      where: { unit: { languageId: enrolment.languageId } },
      orderBy: [{ unit: { sortOrder: "asc" } }, { sortOrder: "asc" }],
      include: { unit: true, exercises: { orderBy: { sortOrder: "asc" } } },
    });
    const course = lessons.filter((l) => STAGES.indexOf(l.unit.stage) >= fromStage);
    const done = new Set(user.lessonResults.map((r) => r.lessonId));
    // One step further along the course with every email, skipping completed lessons.
    const lesson = course.slice(user.emailLogs.length).find((l) => !done.has(l.id))
      ?? course.find((l) => !done.has(l.id));
    if (!lesson) { console.log(`  ${user.id}: course finished, nothing to send`); skipped++; continue; }

    // Exercises often test the same word both ways ("ĩmwe = One", "1 = ĩmwe"): keep each word once.
    const seen = new Set<string>();
    const phrases = lesson.exercises
      .flatMap((e) => phrasesFrom(e.type, (e.data ?? {}) as Json))
      .filter((p) => {
        const keys = [p.phrase, p.meaning].map((k) => k.trim().toLowerCase());
        if (!p.phrase || keys.some((k) => seen.has(k))) return false;
        keys.forEach((k) => seen.add(k));
        return true;
      })
      .slice(0, MAX_PHRASES);

    const { subject, html, text } = buildLessonEmail({
      name: user.name,
      languageName: enrolment.language.name,
      unitTitle: lesson.unit.title,
      lessonTitle: lesson.title,
      intro: introText(lesson.introContent),
      phrases,
      lessonUrl: `${appUrl}/learn/${enrolment.language.slug}/lesson/${lesson.id}`,
      unsubscribeUrl: makeUnsubscribeUrl(user.id),
    });

    if (DRY_RUN) {
      const file = `/tmp/lesson-email-${user.id}.html`;
      fs.writeFileSync(file, html);
      console.log(`  (dry-run) ${user.id}: "${subject}" with ${phrases.length} phrases -> ${file}`);
      sent++;
      continue;
    }
    try {
      await transporter.sendMail({ from, to: user.email, subject, html, text });
      if (!ONLY_ADMINS) await prisma.emailLog.create({ data: { userId: user.id, type: EMAIL_TYPE, subject } });
      console.log(`  sent to ${user.id}${ONLY_ADMINS ? " (test, not logged)" : ""}: "${subject}"`);
      sent++;
    } catch (err) {
      console.error(`  failed for ${user.id}:`, err);
      errors++;
    }
  }
  console.log(`Lesson email done: ${sent} sent, ${skipped} skipped, ${errors} errors${DRY_RUN ? " (dry-run)" : ""}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect().then(() => pool.end()));

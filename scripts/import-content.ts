/**
 * Generates new AI-authored practice lessons for any unit, across any active
 * language, that's below its targetLessonCount. Source sentences come from real
 * parallel-text datasets — Ollama only writes the wrong-answer distractors,
 * never the sentences themselves. Writes directly to the DB.
 *
 * Sources (see DATASETS below):
 *   kikuyu: DigiGreen/KikuyuEnglish_translation (CC BY 4.0), stored in scripts/data/kikuyu-english.json
 *   luo: thinkKenya/kenyan-low-resource-language-data luo_swa (CC BY 4.0) — answers are in Swahili
 *   luhya/kamba: no source at the moment, so their units are skipped
 *
 * Usage: npx tsx scripts/import-content.ts [--dry-run] [--language kikuyu] [--max N]
 */
// Batch run: give each Ollama call up to 4 minutes (under Node fetch's 5-minute header limit).
process.env.OLLAMA_TIMEOUT_MS ??= String(4 * 60_000);

import { db } from "./lib/db";
import { askQwen } from "../src/lib/ollama";
import { ExerciseType, type Prisma } from "../src/generated/prisma/client";
import fs from "fs";
import path from "path";

const DRY_RUN = process.argv.includes("--dry-run");
const args = process.argv.slice(2);
const languageFilter = args[args.indexOf("--language") + 1]; // optional; loops all active languages if omitted
const MAX_TOTAL_PER_RUN = Number(args[args.indexOf("--max") + 1] ?? (process.env.CONTENT_GEN_MAX_TOTAL_PER_RUN ?? 3));
const EXERCISES_PER_LESSON = 6;

// answer: the language of the correct option (the exercise asks what the sentence means in it).
type Source =
  | { kind: "local"; file: string; answer: "English" | "Swahili" }
  | { kind: "hf"; dataset: string; config: string; srcField: string; tgtField: string; rows: number;
      answer: "English" | "Swahili" };

// - kikuyu: DigiGreen/KikuyuEnglish_translation (CC BY 4.0). It is a single .xlsx that the HF rows API
//   cannot read, so its pairs were converted once into scripts/data/kikuyu-english.json (Kikuyu side
//   3-12 words, English/Kikuyu word ratio 0.5-2 to drop misaligned rows).
// - luo: thinkKenya/kenyan-low-resource-language-data (CC BY 4.0, gated: needs HF_TOKEN), config luo_swa.
//   It pairs Luo with SWAHILI, so Luo lessons ask for the Swahili meaning (agreed 2026-11-30).
// - luhya / kamba: no source. The same dataset now only has Luo, Kalenjin and Taita (luo_swa, kln_swa, dav_swa).
const DATASETS: Record<string, Source> = {
  kikuyu: { kind: "local", file: "scripts/data/kikuyu-english.json", answer: "English" },
  luo: { kind: "hf", dataset: "thinkKenya/kenyan-low-resource-language-data", config: "luo_swa",
         srcField: "translation.luo", tgtField: "translation.swa", rows: 23446, answer: "Swahili" },
};

interface GeneratedExercise {
  type: ExerciseType;
  sortOrder: number;
  data: Prisma.InputJsonValue;
}

// Both source datasets are gated ("auto" approval): the rows API returns 401
// unless the request carries a token from an account that accepted their terms.
const HF_TOKEN = process.env.HF_TOKEN?.trim();

async function fetchRows(dataset: string, config: string, offset: number, length: number) {
  const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(dataset)}&config=${config}&split=train&offset=${offset}&length=${length}`;
  const res = await fetch(url, HF_TOKEN ? { headers: { Authorization: `Bearer ${HF_TOKEN}` } } : undefined);
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      HF_TOKEN
        ? `HF API error: ${res.status} for gated dataset ${dataset}; accept its terms on huggingface.co with the account that owns HF_TOKEN`
        : `HF API error: ${res.status}; ${dataset} is gated, so set HF_TOKEN in .env`,
    );
  }
  if (!res.ok) throw new Error(`HF API error: ${res.status}`);
  const json = (await res.json()) as { rows: { row: Record<string, unknown> }[] };
  return json.rows.map((r) => r.row);
}

/** Read a dotted path such as "translation.luo" from a dataset row. */
function pick(row: Record<string, unknown>, path: string): string {
  const value = path.split(".").reduce<unknown>((v, key) => (v as Record<string, unknown> | undefined)?.[key], row);
  return typeof value === "string" ? value.trim() : "";  // the luo_swa answers carry trailing spaces
}

const localPairs = new Map<string, { src: string; tgt: string }[]>();

/** A random sample of sentence pairs (src = the dialect, tgt = the answer language) from a source. */
async function samplePairs(info: Source, count: number): Promise<{ src: string; tgt: string }[]> {
  if (info.kind === "local") {
    if (!localPairs.has(info.file)) {
      const rows = JSON.parse(fs.readFileSync(info.file, "utf8")) as { kikuyu: string; english: string }[];
      localPairs.set(info.file, rows.map((r) => ({ src: r.kikuyu, tgt: r.english })));
    }
    return shuffle(localPairs.get(info.file)!).slice(0, count);
  }
  // Random offset so repeated runs sample different parts of the dataset instead
  // of always re-fetching the same rows (most of which get filtered out anyway).
  const offset = Math.floor(Math.random() * Math.max(1, info.rows - count));
  const rows = await fetchRows(info.dataset, info.config, offset, count);
  return rows.map((r) => ({ src: pick(r, info.srcField), tgt: pick(r, info.tgtField) }));
}

function isUsable(src: string, tgt: string): boolean {
  const words = src.trim().split(/\s+/);
  return words.length >= 3 && words.length <= 12 && !/[<>{}[\]\\]/.test(src) && tgt.length > 3;
}

async function generateDistractors(src: string, tgt: string, lang: string, answer: string): Promise<string[]> {
  const prompt = `Given this sentence pair:
${lang} source: "${src}"
Correct ${answer} translation: "${tgt}"

Generate exactly 3 plausible but WRONG ${answer} translations as multiple-choice distractors.
They should be believable mistakes — wrong meaning but grammatically natural ${answer}.
Each one must clearly change the meaning (a different subject, action, object or detail).
Never write a paraphrase or synonym of the correct translation.
Output ONLY a valid JSON array with exactly 3 strings: ["wrong1","wrong2","wrong3"]`;

  try {
    const raw = await askQwen(prompt);
    const match = raw.match(/\[[\s\S]*?\]/);
    if (!match) return [];
    const arr = JSON.parse(match[0]) as unknown[];
    if (!Array.isArray(arr) || arr.length < 3) return [];
    return arr.slice(0, 3).map(String);
  } catch {
    return [];
  }
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function existingPromptsForLanguage(languageId: string): Promise<Set<string>> {
  const exercises = await db.exercise.findMany({
    where: { lesson: { unit: { languageId } } },
    select: { data: true },
  });
  const set = new Set<string>();
  for (const ex of exercises) {
    const p = (ex.data as Record<string, unknown>)?.prompt;
    if (typeof p === "string") set.add(p);
  }
  return set;
}

async function buildLessonExercises(languageSlug: string, existingPrompts: Set<string>): Promise<GeneratedExercise[] | null> {
  const info = DATASETS[languageSlug];
  if (!info) return null;

  const usable = (await samplePairs(info, EXERCISES_PER_LESSON * 6))
    .filter((p) => isUsable(p.src, p.tgt))
    .filter((p) => !existingPrompts.has(p.src))
    .slice(0, EXERCISES_PER_LESSON);

  if (usable.length < 3) return null; // not enough fresh material this run

  const exercises: GeneratedExercise[] = [];
  for (let i = 0; i < usable.length; i++) {
    const { src, tgt } = usable[i];
    const distractors = await generateDistractors(src, tgt, languageSlug, info.answer);
    if (distractors.length < 3) continue;

    const options = shuffle([
      { id: "a", text: tgt, isCorrect: true },
      ...distractors.map((d, idx) => ({ id: String.fromCharCode(98 + idx), text: d, isCorrect: false })),
    ]);

    exercises.push({
      type: "MULTIPLE_CHOICE_TRANSLATE" as ExerciseType,
      sortOrder: exercises.length + 1,
      data: { prompt: src, instruction: info.answer === "English" ? "What does this mean?" : `What does this mean in ${info.answer}?`, options },
    });
  }

  return exercises.length >= 3 ? exercises : null;
}

async function generateLessonsForUnit(unit: {
  id: string;
  languageId: string;
  title: string;
  language: { slug: string; name: string };
}): Promise<number> {
  const [existingPrompts, lessonCount] = await Promise.all([
    existingPromptsForLanguage(unit.languageId),
    db.lesson.count({ where: { unitId: unit.id } }),
  ]);

  const exercises = await buildLessonExercises(unit.language.slug, existingPrompts);
  if (!exercises) {
    console.warn(`    ⚠️  Not enough fresh sentences available for ${unit.language.slug} right now`);
    return 0;
  }

  const nextSortOrder = lessonCount + 1;
  const title = `Extra Practice ${nextSortOrder}`;

  if (DRY_RUN) {
    const outDir = path.join("src", "data", "seed", "generated");
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, `${unit.language.slug}-${new Date().toISOString().split("T")[0]}-${unit.id}.json`);
    fs.writeFileSync(outFile, JSON.stringify({ title, unitId: unit.id, exercises }, null, 2));
    console.log(`    ✓ (dry-run) "${title}" → ${outFile}`);
    return 1;
  }

  await db.lesson.create({
    data: {
      unitId: unit.id,
      title,
      sortOrder: nextSortOrder,
      xpReward: 10,
      type: "REVIEW",
      source: "ai-generated",
      exercises: { create: exercises },
    },
  });

  console.log(`    ✓ "${title}" (${exercises.length} exercises)`);
  return 1;
}

async function run() {
  const start = Date.now();
  console.log(`\n📝 Content Generator started at ${new Date().toISOString()}${DRY_RUN ? " (dry-run)" : ""}`);

  const units = await db.unit.findMany({
    where: {
      language: { isActive: true, ...(languageFilter ? { slug: languageFilter } : {}) },
    },
    include: { _count: { select: { lessons: true } }, language: true },
    orderBy: [{ language: { sortOrder: "asc" } }, { sortOrder: "asc" }],
  });

  const underStocked = units.filter((u) => u._count.lessons < u.targetLessonCount && DATASETS[u.language.slug]);
  console.log(`Found ${underStocked.length} units below target lesson count`);
  const noSource = [...new Set(units.filter((u) => u._count.lessons < u.targetLessonCount && !DATASETS[u.language.slug])
    .map((u) => u.language.name))];
  if (noSource.length) console.log(`  Skipped (no sentence source yet): ${noSource.join(", ")}`);

  let created = 0;
  const errors: string[] = [];

  for (const unit of underStocked) {
    if (created >= MAX_TOTAL_PER_RUN) {
      console.log(`  ⏸️  Reached max per run (${MAX_TOTAL_PER_RUN}) — remaining units continue next run`);
      break;
    }
    console.log(`\n  📚 Unit: "${unit.title}" [${unit.language.name}]`);
    try {
      created += await generateLessonsForUnit(unit);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ❌ Unit "${unit.title}": ${msg}`);
      errors.push(`${unit.title}: ${msg}`);
    }
  }

  const durationMs = Date.now() - start;
  if (!DRY_RUN) {
    await db.generatorLog.create({
      data: { workerType: "content", unitsProcessed: underStocked.length, itemsCreated: created, errors, durationMs },
    });
  }

  console.log(`\n✅ Content Generator done — ${created} new lessons, ${(durationMs / 1000).toFixed(1)}s`);
  await db.$disconnect();
}

run().catch(async (err) => {
  console.error("Content Generator fatal error:", err);
  await db.$disconnect();
  process.exit(1);
});

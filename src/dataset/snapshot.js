import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, createReadStream, createWriteStream, renameSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import readline from "node:readline";
import path from "node:path";
import { config } from "../config.js";
import { contentHash, isTrainable } from "../domain/article.js";
import { licenceSnapshotFields } from "../domain/licence.js";
import { preScreen } from "../domain/review-gates.js";
import { assess as assessLanguage, detectLanguage } from "../domain/language.js";
import { assessContentQuality, isContentEligible } from "../domain/content-quality.js";
import { explainFocusText, LANGUAGE_MECHANICS_STRONG_TERMS, LANGUAGE_MECHANICS_WEAK_TERMS, LANGUAGE_MECHANICS_STRONG_PHRASES, COMMERCIAL_NEGATIVE_TERMS, COMMERCIAL_NEGATIVE_PHRASES, TECHNICAL_NEGATIVE_TERMS, TECHNICAL_NEGATIVE_PHRASES } from "../discovery/mission-profile.js";
import { isTrainingProseEligible } from "../domain/training-prose.js";
import { commonLinesFromCounts, corpusRowForArticle, countCorpusLines } from "./corpus-text.js";
import { applyDiversityCaps, computeCorpusDiversity } from "./diversity.js";
import { normalizeSourceUrl } from "./partition.js";
import { canonicalSourceUrl, captureIdentity, isArchiveCapture, originalSourceUrl, publisherIdentity, sourcePublisher } from "./source-identity.js";

/**
 * Immutable article snapshots (requirement #2 + #17).
 *
 * Training NEVER reads the live article store. A snapshot is baked ONCE into a
 * hash-sealed NDJSON file; the TrainingRun records the exact datasetId +
 * datasetVersion (+ content hash) it consumed, so any historical run is
 * byte-for-byte reproducible. The file is never rewritten.
 *
 * Fresh input is REVIEWED-and-unconsumed. A bounded replay share of consumed
 * REVIEWED rows and separately-packed validation rows may be appended. The
 * replay share is SIZED by estimated training tokens (not article counts), and
 * the authoritative tokenizer-measured share is recorded by the trainer. There is
 * deliberately NO reward-based synthetic cap: the training unit is continuous
 * article text and the training signal is next-token prediction, so there is no
 * reward in the signal to hack and no echo-chamber failure mode to cap. Synthetic share is
 * REPORTED in the manifest for observation, never used to drop rows.
 *
 * The only hard guard is the evaluation leak guard: any article whose content
 * hash collides with the frozen evaluation set is excluded. The eval set can
 * never be trained on.
 */

export function rowForArticle(article, { corpusRole = "train" } = {}) {
  return {
    articleId: article.articleId,
    contentHash: article.contentHash ?? contentHash(article.text),
    text: article.text,
    domain: article.domain ?? "general",
    importance: article.importance ?? "Normal",
    origin: article.origin ?? "curated",
    createdAt: article.createdAt ?? new Date().toISOString(),
    // The trainer packs fresh and replay into one training stream and packs
    // validation separately, so a larger validation set never removes training
    // blocks. Omitted for fresh rows to keep their historical bytes stable.
    ...(corpusRole && corpusRole !== "train" ? { corpusRole } : {}),
    // Source→curated provenance, carried ONLY when the store recorded it: the
    // `text` above is exactly what the trainer tokenises, and these fields tie
    // that trained string back to the original fetch (URL + fetched-content
    // hash) and the teacher that transformed it. Absent fields are omitted so
    // rows written before this existed serialise identically.
    ...(article.sourceUrl ? { sourceUrl: article.sourceUrl } : {}),
    ...(originalSourceUrl(article) && originalSourceUrl(article) !== article.sourceUrl ? { originalSourceUrl: originalSourceUrl(article) } : {}),
    ...(canonicalSourceUrl(article) ? { canonicalSourceUrl: canonicalSourceUrl(article) } : {}),
    // Stable source/publisher identities used by corpus diversity caps. The
    // sourceId stays the exact fetched representation for replay/provenance;
    // publisherId is the underlying publisher, never the archive host.
    sourceId: article.fetchedContentHash ?? normalizeSourceUrl(article.sourceUrl) ?? article.articleId,
    publisherId: publisherIdentity(article)?.publisherDomain ?? sourcePublisher(article) ?? article.sourceDomain ?? article.source ?? "unknown",
    ...(article.fetchedContentHash ? { fetchedContentHash: article.fetchedContentHash } : {}),
    ...(article.model ? { teacherModel: article.model } : {}),
    ...licenceSnapshotFields(article.licence),
  };
}

/**
 * Cheap, deterministic token estimate used only to SIZE replay/validation
 * selection before the tokenizer is available. The Python preflight reports
 * the authoritative counts afterwards; choosing by characters cannot change
 * what is trained once the snapshot is fixed.
 */
export function estimateTokenCount(text) {
  return Math.max(0, Math.ceil(String(text ?? "").length / 4));
}

export const TRAINING_SUBJECTS = Object.freeze([
  "general",
  "history",
  "science",
  "technology",
  "society",
  "arts",
]);

const SUBJECT_ALIASES = Object.freeze({
  general: "general",
  history: "history",
  "ancient history": "history",
  "world history": "history",
  archaeology: "history",
  biography: "history",
  science: "science",
  physics: "science",
  chemistry: "science",
  biology: "science",
  astronomy: "science",
  medicine: "science",
  health: "science",
  healthcare: "science",
  nature: "science",
  climate: "science",
  environment: "science",
  geography: "science",
  mathematics: "science",
  math: "science",
  statistics: "science",
  technology: "technology",
  tech: "technology",
  "computer science": "technology",
  computers: "technology",
  software: "technology",
  engineering: "technology",
  "machine learning": "technology",
  "artificial intelligence": "technology",
  internet: "technology",
  security: "technology",
  blockchain: "technology",
  society: "society",
  politics: "society",
  government: "society",
  business: "society",
  finance: "society",
  economics: "society",
  law: "society",
  education: "society",
  news: "society",
  art: "arts",
  arts: "arts",
  music: "arts",
  literature: "arts",
  philosophy: "arts",
  religion: "arts",
  film: "arts",
  photography: "arts",
  fiction: "arts",
  poetry: "arts",
  theater: "arts",
  "applied arts and sciences": "arts",
});

const DEFAULT_SUBJECT_MIX_TEXT = "general:35,history:17.5,science:15,technology:20,society:5,arts:7.5";

// Boundary-aware fallback vocabulary. Exact aliases above remain authoritative;
// these patterns handle qualified labels such as "quantum physics" without
// letting an unrelated word substring (e.g. "smart" containing "art") move an
// article into the wrong subject bucket. Unicode-aware boundaries also stop
// accented words such as "arté" from matching the bare token "art".
const SUBJECT_WORD_PREFIX = "(?<![\\p{L}\\p{N}])";
const SUBJECT_WORD_SUFFIX = "(?![\\p{L}\\p{N}])";
const subjectWords = (body) => new RegExp(`${SUBJECT_WORD_PREFIX}(?:${body})${SUBJECT_WORD_SUFFIX}`, "u");

const SUBJECT_PATTERNS = Object.freeze([
  ["history", subjectWords("[\\p{L}\\p{N}]*history|archaeolog[\\p{L}\\p{N}]*")],
  ["science", subjectWords("(?!conscience)[\\p{L}\\p{N}]*science[\\p{L}\\p{N}]*|scientific|(?!metaphysics)[\\p{L}\\p{N}]*physics|physicist[\\p{L}\\p{N}]*|astro|astronom[\\p{L}\\p{N}]*|astrophysic[\\p{L}\\p{N}]*|astronaut[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*chem(?:istry|ical|icals|ist|ists)?|chemotherap[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*biolog[\\p{L}\\p{N}]*|(?!comedic)[\\p{L}\\p{N}]*medic[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*health[\\p{L}\\p{N}]*")],
  ["technology", subjectWords("[\\p{L}\\p{N}]*tech(?!nique)[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*comput[\\p{L}\\p{N}]*|software[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*engineer[\\p{L}\\p{N}]*|machine learning|artificial intelligence|internet|blockchain[\\p{L}\\p{N}]*")],
  ["society", subjectWords("society|societies|[\\p{L}\\p{N}]*politic[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*financ[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*econom[\\p{L}\\p{N}]*|[\\p{L}\\p{N}]*business[\\p{L}\\p{N}]*|(?:un)?law(?:ful(?:ly)?|less|makers?|making|suits?|yers?|s)?|[\\p{L}\\p{N}]*education[\\p{L}\\p{N}]*")],
  ["arts", subjectWords("art|arts|artist[\\p{L}\\p{N}]*|art(?:sy|ful)[\\p{L}\\p{N}]*|artwork[\\p{L}\\p{N}]*|artefact[\\p{L}\\p{N}]*|artifact[\\p{L}\\p{N}]*|artisan[\\p{L}\\p{N}]*|music[\\p{L}\\p{N}]*|literat[\\p{L}\\p{N}]*|literary|philosoph[\\p{L}\\p{N}]*|religio[\\p{L}\\p{N}]*|museum|museums|gallery|galleries|painting[\\p{L}\\p{N}]*|painter[\\p{L}\\p{N}]*|sculptur[\\p{L}\\p{N}]*|sculptor[\\p{L}\\p{N}]*|film[\\p{L}\\p{N}]*|fiction|fictions|fictional|nonfiction|nonfictional|photograph[\\p{L}\\p{N}]*|poet[\\p{L}\\p{N}]*|poem|poems|theat(?:er|re)[\\p{L}\\p{N}]*|cinema[\\p{L}\\p{N}]*|drama[\\p{L}\\p{N}]*|opera|operas|operatic|orchestra[\\p{L}\\p{N}]*|ballet[\\p{L}\\p{N}]*|danc[\\p{L}\\p{N}]*")],
]);

/** Deterministic subject bucket used only for training-balance selection. */
export function trainingSubject(domain) {
  const raw = String(domain ?? "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (SUBJECT_ALIASES[raw]) return SUBJECT_ALIASES[raw];
  for (const [subject, pattern] of SUBJECT_PATTERNS) {
    if (pattern.test(raw)) return subject;
  }
  return "general";
}

/** Parse `subject:percent,...` into the six fixed buckets. Percentages are
 * normalised to 100 so an operator typo cannot silently oversubscribe. */
export function parseSubjectMix(text = DEFAULT_SUBJECT_MIX_TEXT) {
  const raw = {};
  for (const part of String(text ?? "").split(",")) {
    const [name, value] = part.split(":", 2);
    const bucket = trainingSubject(name);
    const pct = Number(value);
    if (!Number.isFinite(pct) || pct <= 0) continue;
    raw[bucket] = (raw[bucket] ?? 0) + pct;
  }
  if (!Object.keys(raw).length) return parseSubjectMix(DEFAULT_SUBJECT_MIX_TEXT);
  const total = Object.values(raw).reduce((n, v) => n + v, 0);
  const mix = {};
  for (const bucket of TRAINING_SUBJECTS) mix[bucket] = ((raw[bucket] ?? 0) / total) * 100;
  return mix;
}

/**
 * Select whole source groups (never artificial duplicates) under token quotas.
 * Strict mode does not borrow another subject's quota; the normal fresh-token
 * floor then waits for genuinely balanced material instead of disguising a
 * general-domain batch as balanced.
 */
export function selectSubjectBalancedGroups(groups, {
  targetDocuments = 40,
  targetTokens = 16000,
  mix = parseSubjectMix(),
  limit = Number.POSITIVE_INFINITY,
  strict = true,
} = {}) {
  const targetDocs = Math.max(0, Number(targetDocuments) || 0);
  const desiredDensity = targetDocs > 0 ? Math.max(1, Number(targetTokens) || 0) / targetDocs : 0;
  const buckets = Object.fromEntries(TRAINING_SUBJECTS.map((s) => [s, []]));
  for (const group of groups) {
    const bucket = TRAINING_SUBJECTS.includes(group.bucket) ? group.bucket : "general";
    buckets[bucket].push(group);
  }
  const selected = [];
  const subjects = {};
  let selectedDocuments = 0;
  let selectedTokens = 0;
  for (const bucket of TRAINING_SUBJECTS) {
    const quotaDocuments = Math.max(0, Math.round(targetDocs * (Number(mix[bucket]) || 0) / 100));
    const ordered = [...buckets[bucket]].sort((a, b) => {
      const ap = a.priority ? 0 : 1;
      const bp = b.priority ? 0 : 1;
      // Prefer whole groups whose tokens-per-document density is near the
      // intended batch density. This avoids both tiny, mass-starved batches and
      // oversized groups that cannot fit the hard source/publisher caps.
      const ad = Math.abs((a.tokens ?? 0) / Math.max(1, a.articles.length) - desiredDensity);
      const bd = Math.abs((b.tokens ?? 0) / Math.max(1, b.articles.length) - desiredDensity);
      return ap - bp || ad - bd || (a.tokens ?? 0) - (b.tokens ?? 0) || (a.order ?? 0) - (b.order ?? 0);
    });
    let tokens = 0;
    let documents = 0;
    let groupsTaken = 0;
    for (const group of ordered) {
      if (documents >= quotaDocuments) break;
      // A whole source group is the atomic unit. Skip one that would overshoot
      // this subject's document quota, the overall document target, or the row
      // limit rather than letting one long source dominate.
      if (documents + group.articles.length > quotaDocuments) continue;
      if (selectedDocuments + group.articles.length > limit) break;
      if (selectedDocuments + group.articles.length > targetDocs) continue;
      selected.push(group);
      tokens += group.tokens;
      documents += group.articles.length;
      selectedDocuments += group.articles.length;
      selectedTokens += group.tokens;
      groupsTaken += 1;
    }
    subjects[bucket] = {
      targetDocuments: quotaDocuments,
      selectedDocuments: documents,
      missingDocuments: Math.max(0, quotaDocuments - documents),
      selectedTokens: tokens,
      groups: groupsTaken,
      availableGroups: buckets[bucket].length,
    };
  }
  if (!strict) {
    const leftovers = groups
      .filter((g) => !selected.includes(g))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const group of leftovers) {
      if (selectedDocuments >= targetDocs) break;
      if (selectedDocuments + group.articles.length > Math.min(limit, targetDocs)) continue;
      selected.push(group);
      selectedDocuments += group.articles.length;
      selectedTokens += group.tokens;
      const bucket = TRAINING_SUBJECTS.includes(group.bucket) ? group.bucket : "general";
      subjects[bucket].selectedDocuments += group.articles.length;
      subjects[bucket].selectedTokens += group.tokens;
      subjects[bucket].missingDocuments = Math.max(0, subjects[bucket].targetDocuments - subjects[bucket].selectedDocuments);
      subjects[bucket].groups += 1;
    }
  }
  const orderedSelected = [...selected].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const articles = orderedSelected.flatMap((g) => g.articles).slice(0, limit);
  const actualTokens = orderedSelected.reduce((n, g) => n + g.tokens, 0);
  const missingDocuments = Object.values(subjects).reduce((n, s) => n + s.missingDocuments, 0);
  const result = {
    articles,
    subjects,
    targetDocuments: targetDocs,
    targetTokens: Math.max(0, Number(targetTokens) || 0),
    selectedDocuments: articles.length,
    selectedTokens: actualTokens,
    shortfallDocuments: missingDocuments,
    missingDocuments,
    missingSubjects: Object.entries(subjects).filter(([, s]) => s.missingDocuments > 0).map(([name]) => name),
    uncoveredSubjects: Object.entries(subjects)
      .filter(([, s]) => s.targetDocuments > 0 && s.selectedDocuments === 0)
      .map(([name]) => name),
  };
  Object.defineProperty(result, "internal", {
    enumerable: false,
    value: {
      selectedGroups: orderedSelected,
      remainingGroups: groups
        .filter((g) => !selected.includes(g))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
    },
  });
  return result;
}

/**
 * Replace cap-removed fresh rows from the SAME subject without consuming,
 * mutating, or reclassifying source material. Caps remain hard limits; a group
 * that cannot fit is skipped and the next eligible same-subject group is tried.
 */
export function topUpBalancedFresh({
  trainingRows = [],
  freshRows = [],
  candidateGroups = [],
  balance = null,
  limit = Number.POSITIVE_INFINITY,
  caps = {},
} = {}) {
  if (!balance) return { addedRows: [], addedDocuments: 0, addedTokens: 0, capRejectedBySubject: {} };
  const selectedIds = new Set([...trainingRows, ...freshRows].map((r) => r.articleId));
  const freshCounts = Object.fromEntries(TRAINING_SUBJECTS.map((s) => [s, 0]));
  for (const row of freshRows) freshCounts[trainingSubject(row.domain)] += 1;
  const targetDocuments = Math.max(0, Number(balance.targetDocuments) || 0);
  let freshDocumentCount = freshRows.length;
  let currentTrainingRows = [...trainingRows];
  const capRejectedBySubject = {};
  const addedRows = [];
  const reject = (subject, reason) => {
    const bucket = capRejectedBySubject[subject] ?? (capRejectedBySubject[subject] = {});
    bucket[reason] = (bucket[reason] ?? 0) + 1;
  };
  const capOptions = {
    maxFallbackTokenShare: caps.maxFallbackTokenShare ?? 0,
    maxSourceTokenShare: caps.maxSourceTokenShare ?? 0,
    maxPublisherTokenShare: caps.maxPublisherTokenShare ?? 0,
    maxUnitsPerSource: caps.maxUnitsPerSource ?? 0,
  };
  for (const subject of TRAINING_SUBJECTS) {
    const target = Number(balance.subjects?.[subject]?.targetDocuments ?? 0);
    if (target <= 0 || freshCounts[subject] >= target) continue;
    const desiredDensity = Number(balance.targetDocuments) > 0
      ? Math.max(1, Number(balance.targetTokens) || 0) / Number(balance.targetDocuments)
      : 0;
    const candidates = candidateGroups
      .filter((g) => g.bucket === subject && g.relief !== true)
      .sort((a, b) => {
        const ap = a.priority ? 0 : 1;
        const bp = b.priority ? 0 : 1;
        const ad = Math.abs((a.tokens ?? 0) / Math.max(1, a.articles.length) - desiredDensity);
        const bd = Math.abs((b.tokens ?? 0) / Math.max(1, b.articles.length) - desiredDensity);
        return ap - bp || ad - bd || (a.tokens ?? 0) - (b.tokens ?? 0) || (a.order ?? 0) - (b.order ?? 0);
      });
    for (const group of candidates) {
      if (freshCounts[subject] >= target) break;
      const remaining = target - freshCounts[subject];
      if (group.articles.length > remaining) continue;
      if (targetDocuments > 0 && freshDocumentCount + group.articles.length > targetDocuments) continue;
      if (currentTrainingRows.length + group.articles.length > limit) continue;
      const rows = group.articles.map((a) => rowForArticle(a));
      if (rows.some((r) => selectedIds.has(r.articleId))) continue;
      const trial = applyDiversityCaps([...currentTrainingRows, ...rows], capOptions);
      const kept = new Set(trial.kept.map((row) => row.articleId));
      const lostExisting = currentTrainingRows.some((row) => !kept.has(row.articleId));
      const lostGroup = rows.some((row) => !kept.has(row.articleId));
      if (lostExisting || lostGroup) {
        const reason = trial.removedByReason?.["source-cap"] ? "source-cap"
          : trial.removedByReason?.["publisher-cap"] ? "publisher-cap"
            : trial.removedByReason?.["source-unit-cap"] ? "source-unit-cap"
              : "cap";
        reject(subject, reason);
        continue;
      }
      for (const row of rows) {
        addedRows.push(row);
        selectedIds.add(row.articleId);
        currentTrainingRows.push(row);
      }
      freshCounts[subject] += rows.length;
      freshDocumentCount += rows.length;
    }
  }
  return {
    addedRows,
    addedDocuments: addedRows.length,
    addedTokens: addedRows.reduce((n, r) => n + estimateTokenCount(r.text), 0),
    capRejectedBySubject,
  };
}


/** Recompute balance evidence from the FINAL fresh rows (after caps and
 * validation-bank removal), so the manifest cannot certify a stale mix. */
export function summarizeSubjectBalance(balance, articles) {
  if (!balance) return null;
  const subjects = {};
  for (const bucket of TRAINING_SUBJECTS) {
    const targetDocuments = Number(balance.subjects?.[bucket]?.targetDocuments ?? 0);
    subjects[bucket] = {
      ...(balance.subjects?.[bucket] ?? {}),
      targetDocuments,
      selectedDocuments: 0,
      selectedTokens: 0,
      missingDocuments: targetDocuments,
    };
  }
  for (const article of articles) {
    const bucket = trainingSubject(article.domain);
    subjects[bucket].selectedDocuments += 1;
    subjects[bucket].selectedTokens += estimateTokenCount(article.text);
  }
  for (const bucket of TRAINING_SUBJECTS) {
    subjects[bucket].missingDocuments = Math.max(0, subjects[bucket].targetDocuments - subjects[bucket].selectedDocuments);
  }
  const missingDocuments = Object.values(subjects).reduce((n, s) => n + s.missingDocuments, 0);
  const selectedTokens = articles.reduce((n, a) => n + estimateTokenCount(a.text), 0);
  const { articles: _selectorArticles, subjects: _selectorSubjects, ...balanceMeta } = balance;
  return {
    ...balanceMeta,
    subjects,
    selectedDocuments: articles.length,
    selectedTokens,
    missingDocuments,
    missingSubjects: Object.entries(subjects).filter(([, s]) => s.missingDocuments > 0).map(([name]) => name),
    uncoveredSubjects: Object.entries(subjects)
      .filter(([, s]) => s.targetDocuments > 0 && s.selectedDocuments === 0)
      .map(([name]) => name),
    shortfallDocuments: missingDocuments,
  };
}

/** Summarise actual selected fresh rows by subject (regardless of mode). */
export function summarizeSubjectDistribution(articles) {
  const documents = Object.fromEntries(TRAINING_SUBJECTS.map((s) => [s, 0]));
  const tokens = Object.fromEntries(TRAINING_SUBJECTS.map((s) => [s, 0]));
  for (const article of articles) {
    const bucket = trainingSubject(article.domain);
    documents[bucket] += 1;
    tokens[bucket] += estimateTokenCount(article.text);
  }
  return { documents, tokens };
}

/**
 * Eligibility for REUSED (already-consumed) rows selected as replay or
 * validation. The fresh delta is filtered at ingest; this is the same policy
 * applied on the way back in, so historical material cannot bypass it.
 */
const TRAINING_FOCUS_PROFILE = Object.freeze({
  mode: "enforce",
  policyVersion: "training-focus-v1",
  minScore: 0.08,
  requireStrongSignal: true,
  strongTerms: LANGUAGE_MECHANICS_STRONG_TERMS,
  weakTerms: LANGUAGE_MECHANICS_WEAK_TERMS,
  strongPhrases: LANGUAGE_MECHANICS_STRONG_PHRASES,
  negativeTerms: [...COMMERCIAL_NEGATIVE_TERMS, ...TECHNICAL_NEGATIVE_TERMS],
  negativePhrases: [...COMMERCIAL_NEGATIVE_PHRASES, ...TECHNICAL_NEGATIVE_PHRASES],
});

function passesTrainingLanguageGate(article, text) {
  const filter = config.languageFilter;
  if (!filter?.enabled || filter.shadow) return true;
  const sourceUrl = article?.sourceUrl ?? null;
  const htmlLang = article?.htmlLang ?? null;
  const decision = assessLanguage(text, {
    minConfidence: Number.isFinite(filter.minConfidence) ? filter.minConfidence : 0.8,
    htmlLang,
    sourceUrl,
  });
  if (decision.verdict !== "non-english") return true;
  // Preserve the valid-English-translation rule: a foreign declaration alone is
  // not decisive when the actual body text leans English.
  const detection = detectLanguage(text, { htmlLang });
  return detection.englishRatio !== null && detection.englishRatio >= 0.5;
}

export function isTrainingFocusEligible(article) {
  return explainFocusText(`${article.sourceUrl ?? ""} ${article.title ?? ""} ${article.text ?? ""}`, TRAINING_FOCUS_PROFILE).qualified;
}

export function reuseEligible(article) {
  if (!article || typeof article.text !== "string") return false;
  if (!isContentEligible({ url: article.sourceUrl ?? "", title: article.title ?? "", text: article.text ?? "" })) {
    return false;
  }
  if (config.trainRequireMissionFocus && !isTrainingFocusEligible(article)) return false;
  if (config.trainRequireProseQuality && !isTrainingProseEligible(article)) return false;
  const gate = preScreen(article.text, {
    sourceUrl: article.sourceUrl ?? null,
    htmlLang: article.htmlLang ?? null,
    languageFilter: config.languageFilter ?? null,
    quality: {
      enabled: true,
      minBigramRatio: config.review.qualityMinBigramRatio,
      maxMojibakeRatio: config.review.qualityMaxMojibakeRatio,
    },
    completeness: { mode: config.review.completenessMode ?? "shadow" },
    pageChrome: { enabled: config.review.gatePageChrome !== false },
    content: {
      enabled: config.review.gateContent !== false,
      minWords: config.review.contentMinWords,
      referenceLineRatio: config.review.contentReferenceLineRatio,
      listLineRatio: config.review.contentListLineRatio,
      navDensity: config.review.contentNavDensity,
    },
  });
  return gate.decision !== "reject";
}

function stableOrder(rows) {
  return [...rows].sort((a, b) => {
    const ha = createHash("sha256").update(String(a.contentHash ?? a.articleId)).digest("hex");
    const hb = createHash("sha256").update(String(b.contentHash ?? b.articleId)).digest("hex");
    return ha < hb ? -1 : ha > hb ? 1 : 0;
  });
}

/** Pick a deterministic replay sample sized to the requested token share. */
export function trimReplayToFreshTarget(rows, { replayPercent = 20, validationArticleIds = null } = {}) {
  const pct = Math.max(0, Math.min(100, Number(replayPercent) || 0));
  // Exclude validation by explicit identity as well as by role. The lifecycle
  // knows the partition's validation IDs even if a row role was lost or a
  // caller supplies rows from a different serialisation path.
  const validationIds = new Set(validationArticleIds ?? []);
  const isValidation = (row) => row.corpusRole === "validation" || validationIds.has(row.articleId);
  const replayRows = rows.filter((row) => row.corpusRole === "replay" && !isValidation(row));
  const nonReplayRows = rows.filter((row) => row.corpusRole !== "replay");
  const freshRows = nonReplayRows.filter((row) => !isValidation(row));
  const freshTokens = freshRows.reduce((sum, row) => sum + estimateTokenCount(row.text), 0);
  const targetTokens = pct >= 100
    ? Number.POSITIVE_INFINITY
    : Math.round((freshTokens * pct) / (100 - pct));
  const keptReplay = [];
  let replayTokens = 0;
  for (const row of replayRows) {
    const tokens = estimateTokenCount(row.text);
    if (replayTokens + tokens > targetTokens) continue;
    keptReplay.push(row);
    replayTokens += tokens;
  }
  const trainingTokens = freshTokens + replayTokens;
  return {
    rows: [...nonReplayRows, ...keptReplay],
    freshRows,
    replayRows: keptReplay,
    removedReplayRows: replayRows.length - keptReplay.length,
    freshTokens,
    replayTokens,
    targetTokens,
    replayShare: trainingTokens ? replayTokens / trainingTokens : 0,
  };
}

export function selectReplayRows(freshRows, replayCandidates, {
  replayPercent = 20,
  maxRows = Number.POSITIVE_INFINITY,
} = {}) {
  const pct = Math.max(0, Math.min(100, Number(replayPercent) || 0));
  if (!pct || !freshRows.length || !replayCandidates.length || maxRows <= 0) return [];
  const freshChars = freshRows.reduce((n, r) => n + String(r.text ?? "").length, 0);
  const targetChars = pct >= 100
    ? Number.POSITIVE_INFINITY
    : Math.round((freshChars * pct) / (100 - pct));
  const chosen = [];
  let chars = 0;
  for (const row of stableOrder(replayCandidates)) {
    if (chosen.length >= maxRows) break;
    const n = String(row.text ?? "").length;
    if (chars + n > targetChars) continue;
    chosen.push(row);
    chars += n;
  }
  if (!chosen.length) {
    const smallest = stableOrder(replayCandidates)
      .filter((r) => !chosen.includes(r))
      .sort((a, b) => String(a.text ?? "").length - String(b.text ?? "").length)[0];
    if (smallest) chosen.push(smallest);
  }
  return chosen;
}

/** Pick enough consumed rows to form the requested number of validation blocks. */
export function selectValidationRows(candidates, {
  validationBlocks = 0,
  seqLen = 128,
  excludeIds = new Set(),
} = {}) {
  if (validationBlocks <= 0 || !candidates.length) return [];
  const targetChars = validationBlocks * seqLen * 5;
  const excluded = new Set(excludeIds);
  const chosen = [];
  let chars = 0;
  for (const row of stableOrder(candidates)) {
    if (excluded.has(row.articleId)) continue;
    chosen.push(row);
    chars += String(row.text ?? "").length;
    if (chars >= targetChars) break;
  }
  return chosen;
}

/** Pull up to `limit` REVIEWED articles out of the live store.
 *
 * Default (`includeConsumed: false`) preserves the historical behaviour: only
 * unconsumed material is collected, so each run trains on the delta. With
 * `includeConsumed: true` we page the WHOLE REVIEWED corpus and backfill
 * `limit - fresh` already-consumed articles, so a run trains on the accumulated
 * corpus rather than a handful of rows.
 *
 * Ordering is deterministic and stable: within each group `articlesPage` walks
 * in ascending insertion order (the store's articleOrder, i.e. oldest first),
 * and fresh (previously unconsumed) rows always precede retained ones, so the
 * same store state always yields the same snapshot bytes.
 *
 * The two groups are kept explicitly apart:
 *   - `freshArticleIds` — articles that were UNCONSUMED at bake time. Only these
 *     may be newly consumed or deferred by the run (see lifecycle bookkeeping);
 *     they are the run's real input.
 *   - retained rows — already consumed, owned by an earlier promoted version.
 *     They contribute training text but are NOT re-consumed or re-deferred.
 *
 * Dedupe is by construction: the consumed and unconsumed pages never overlap
 * (the `consumed` filter is exclusive).
 */
function strictDedupeFreshArticles(candidates) {
  const selected = [];
  const seenIds = new Set();
  const seenHashes = new Set();
  const seenUrls = new Set();
  const metrics = {
    duplicateArticleIds: 0,
    duplicateContentHashes: 0,
    duplicateCanonicalUrls: 0,
  };
  // Deterministic representative: lexicographically smallest article ID wins.
  const ordered = [...candidates].sort((a, b) => String(a.articleId).localeCompare(String(b.articleId)));
  for (const article of ordered) {
    if (seenIds.has(article.articleId)) {
      metrics.duplicateArticleIds += 1;
      continue;
    }
    const row = rowForArticle(article);
    const hash = contentHash(row.text);
    const url = canonicalSourceUrl(article) || normalizeSourceUrl(article.sourceUrl) || null;
    if (seenHashes.has(hash)) {
      metrics.duplicateContentHashes += 1;
      continue;
    }
    if (url && seenUrls.has(url)) {
      metrics.duplicateCanonicalUrls += 1;
      continue;
    }
    seenIds.add(article.articleId);
    seenHashes.add(hash);
    if (url) seenUrls.add(url);
    selected.push(article);
  }
  return { selected, metrics };
}

export function collectRowsFromArticles(
  store,
  {
    limit = config.snapshotLimit,
    includeConsumed = config.snapshotIncludeConsumed,
    replayPercent = 0,
    validationBlocks = 0,
    validationSeqLen = config.trainSeqLen,
    corpusMode = config.trainCorpusMode,
    deferValidationPartition = false,
    historicalArticleIds = null,
    evalGuard = null,
    strictFreshOnly = false,
  } = {},
) {
  const historicallyExposed = historicalArticleIds instanceof Set
    ? historicalArticleIds
    : new Set(historicalArticleIds ?? []);

  if (corpusMode === "raw-text") {
    return collectRawTextRowsFromArticles(store, {
      limit,
      includeConsumed,
      replayPercent,
      validationBlocks,
      validationSeqLen,
      corpusMode,
      deferValidationPartition,
      historicalArticleIds: historicallyExposed,
      evalGuard,
      strictFreshOnly,
    });
  }
  let rows = [];
  let freshArticleIds = [];
  let replayPoolSize = 0;
  let replayZeroReason = null;
  let replayCapRemoved = 0;
  let fresh = 0;
  let retained = 0;
  const qualityExcludedReasons = new Map();
  const qualityExcludedSamples = [];
  // A rejected/inconclusive batch is deferred, not consumed. Without this
  // ledger check its members remain REVIEWED/unconsumed and can be selected
  // again as "fresh". Treat every previously selected fresh ID as non-fresh;
  // it remains available through the explicit replay path.
  const attemptedFreshIds = new Set();
  const contributionRows = typeof store.listContributions === "function"
    ? store.listContributions()
    : (Array.isArray(store.contributions) ? store.contributions : []);
  for (const record of contributionRows) {
    for (const id of record?.freshArticleIds ?? []) attemptedFreshIds.add(id);
  }
  let attemptedFreshExcluded = 0;
  let strictCandidateFreshArticles = 0;
  let strictAttemptedExcluded = 0;
  let subjectBalance = null;

  const drain = (consumed, target, { replayOnlyOnly = false, preferUnexposed = null } = {}) => {
    const preferred = [];
    const fallback = [];
    const priority = preferUnexposed instanceof Set && preferUnexposed.size > 0 ? preferUnexposed : null;
    const freshCandidates = [];
    const balancedGroups = [];
    let balanceOrder = 0;
    let cursor = null;
    while (true) {
      const { items, nextCursor } = store.articlesPage({
        after: cursor,
        limit: 200,
        status: "REVIEWED",
        consumed,
        includeRawText: false,
        ...(replayOnlyOnly ? { replayOnly: true } : {}),
      });
      for (const a of items) {
        // For the unconsumed FRESH group, `isTrainable` excludes RETIRED,
        // cooldown and replayOnly edges. The replay-only drain selects unconsumed
        // REVIEWED rows whose fresh retries are exhausted (they re-enter only
        // through the replay pool); a consumed row is REVIEWED by status filter.
        if (!consumed && !replayOnlyOnly && !isTrainable(a)) continue;
        // Explicit bounded retries are intentional: a deferred batch with a
        // finite retry count may be retried as fresh until it becomes replayOnly.
        // Only silent reuse of an old attempted article is excluded.
        const explicitFreshRetry = Number(a.deferralRetries) > 0 && a.replayOnly !== true;
        if (!consumed && !replayOnlyOnly && strictFreshOnly) strictCandidateFreshArticles += 1;
        if (!consumed && !replayOnlyOnly && attemptedFreshIds.has(a.articleId)) {
          if (strictFreshOnly) strictAttemptedExcluded += 1;
          if (!explicitFreshRetry || strictFreshOnly) {
            if (!strictFreshOnly) attemptedFreshExcluded += 1;
            continue;
          }
        }
        if (evalGuard?.contains?.(a)) continue;
        if (!consumed && !replayOnlyOnly) {
          freshCandidates.push(a);
        } else if (priority && !priority.has(a.articleId)) {
          preferred.push(a);
        } else {
          fallback.push(a);
        }
      }
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    if (consumed || replayOnlyOnly) {
      if (!priority) return fallback.slice(0, target);
      if (preferred.length >= target) return preferred.slice(0, target);
      return [...preferred, ...fallback].slice(0, target);
    }

    // Curated extraction emits a page as many paragraph-sized units. Judging
    // each unit alone wrongly rejects a long, coherent article as a pile of
    // sub-150-word fragments. Judge prose/quality ONCE per source page, then
    // retain the individual units (preserving their provenance and IDs).
    const groups = new Map();
    for (const a of freshCandidates) {
      const key = canonicalSourceUrl(a) || captureIdentity(a) || a.articleId;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(a);
    }
    for (const originalGroup of groups.values()) {
      // Several archive captures can represent the same underlying page. Keep
      // the units of ONE capture per canonical source in this batch; other
      // captures remain in the ledger and replay pool for future batches.
      let group = originalGroup;
      const captures = new Map();
      for (const a of originalGroup) {
        const capture = captureIdentity(a);
        if (!captures.has(capture)) captures.set(capture, []);
        captures.get(capture).push(a);
      }
      if (captures.size > 1) {
        const ranked = [...captures.values()].sort((a, b) => {
          const archiveA = isArchiveCapture(a[0]) ? 1 : 0;
          const archiveB = isArchiveCapture(b[0]) ? 1 : 0;
          if (archiveA !== archiveB) return archiveA - archiveB;
          const charsA = a.reduce((n, x) => n + String(x.text ?? "").length, 0);
          const charsB = b.reduce((n, x) => n + String(x.text ?? "").length, 0);
          return charsB - charsA;
        });
        group = ranked[0];
      }
      const source = group[0];
      const groupText = group
        .map((a) => String(a.text ?? "").trim())
        .filter(Boolean)
        .join("\n\n");
      const candidate = { ...source, text: groupText };
      const quality = assessContentQuality({ url: candidate.sourceUrl ?? "", title: candidate.title ?? "", text: groupText });
      let excludedReasons = null;
      if (quality.decision !== "allow") excludedReasons = quality.reasons;
      else if (!passesTrainingLanguageGate(candidate, groupText)) excludedReasons = ["training-language"];
      else if (config.trainRequireMissionFocus && !isTrainingFocusEligible(candidate)) excludedReasons = ["mission-focus"];
      else if (config.trainRequireProseQuality && !isTrainingProseEligible(candidate)) excludedReasons = ["training-prose"];
      if (excludedReasons) {
        for (const reason of excludedReasons) qualityExcludedReasons.set(reason, (qualityExcludedReasons.get(reason) ?? 0) + group.length);
        if (qualityExcludedSamples.length < 200) {
          qualityExcludedSamples.push({
            articleId: source.articleId,
            articleIds: group.map((a) => a.articleId),
            reasons: excludedReasons,
            sourceUrl: source.sourceUrl ?? null,
            title: source.title ?? null,
            words: (groupText.match(/[A-Za-z0-9']+/g) ?? []).length,
            sentences: (groupText.match(/[.!?]+(?=\s|$)/g) ?? []).length,
            units: group.length,
            htmlLang: source.htmlLang ?? null,
            publisher: source.publisherId ?? source.publisher ?? null,
            excerpt: groupText.replace(/\s+/g, " ").slice(0, 360),
          });
        }
        continue;
      }
      if (config.trainSubjectBalanceEnabled) {
        balancedGroups.push({
          bucket: trainingSubject(source.domain),
          articles: [...group],
          tokens: estimateTokenCount(groupText),
          priority: Boolean(priority && group.some((a) => !priority.has(a.articleId))),
          order: balanceOrder++,
        });
        // Scan all eligible fresh groups: a later unexposed group may be the
        // only material for a sparse subject or a preferred prospective source.
        continue;
      }
      for (const a of group) {
        if (priority && !priority.has(a.articleId)) preferred.push(a);
        else fallback.push(a);
      }
      if (preferred.length >= target) break;
    }
    if (config.trainSubjectBalanceEnabled) {
      subjectBalance = selectSubjectBalancedGroups(balancedGroups, {
        targetDocuments: config.trainSubjectBalanceTargetDocuments,
        targetTokens: config.trainSubjectBalanceTargetTokens,
        mix: parseSubjectMix(config.trainSubjectBalanceMix),
        limit: target,
        strict: config.trainSubjectBalanceStrict !== false,
      });
      return subjectBalance.articles;
    }
    if (!priority) return fallback.slice(0, target);
    if (preferred.length >= target) return preferred.slice(0, target);
    return [...preferred, ...fallback].slice(0, target);
  };

  // When a prospective/validation split is required, an older backlog of
  // historically-exposed but still-unconsumed articles must not consume the
  // whole fresh row budget: that can hide every prospective article behind the
  // limit and make the run wait forever even though new material exists. Prefer
  // unexposed rows for the fresh delta, then backfill with the historical
  // backlog if there are not enough of them.
  const allFresh = drain(false, limit, {
    preferUnexposed: historicallyExposed.size > 0 ? historicallyExposed : null,
  });
  // Replay is sized by ESTIMATED TRAINING TOKENS, not by article count: the
  // fresh delta wins the whole row budget, and replay rows are selected (from
  // the consumed/retained pool) until their estimated token mass reaches the
  // configured share of the fresh stream, then trimmed to fit the row cap. The
  // Python packer reports the AUTHORITATIVE token share afterwards, so the
  // selection can only target the proportion — never silently claim it.
  //
  // When the legacy full-backfill switch is on, fresh rows still win the whole
  // budget and retained rows fill only the remainder, preserving the historical
  // semantics.
  const pct = strictFreshOnly
    ? 0
    : includeConsumed ? 100 : Math.max(0, Math.min(99, Number(replayPercent) || 0));
  const strictDedupe = strictFreshOnly
    ? strictDedupeFreshArticles(allFresh)
    : { selected: allFresh, metrics: { duplicateArticleIds: 0, duplicateContentHashes: 0, duplicateCanonicalUrls: 0 } };
  const chosenFresh = strictDedupe.selected.slice(0, limit);
  for (const a of chosenFresh) {
    rows.push(rowForArticle(a));
    fresh += 1;
    freshArticleIds.push(a.articleId);
  }

  let replayRows = [];
  let validationRows = [];
  if (includeConsumed && !strictFreshOnly) {
    const remaining = Math.max(0, limit - rows.length);
    for (const a of drainReplayPool(store, { target: remaining, extraIds: attemptedFreshIds }).filter(reuseEligible).filter((a) => !evalGuard?.contains?.(a))) {
      rows.push(rowForArticle(a));
      retained += 1;
    }
  } else {
    const needReplay = pct > 0;
    const needValidation = validationBlocks > 0 && !deferValidationPartition;
    if (needReplay || needValidation) {
      const poolLimit = Math.max(512, limit * 4);
      const freshChars = chosenFresh.reduce((n, a) => n + String(a.text ?? "").length, 0);
      const replayCharTarget = needReplay && pct > 0
        ? Math.ceil((freshChars * pct) / (100 - pct) * 1.25)
        : 0;
      // The replay reservoir is consumed REVIEWED material plus replay-only
      // material whose fresh retries were exhausted (W3): rejected candidate
      // weights never delete the source knowledge. Re-check the SAME
      // deterministic gates on the text before any of it can re-enter training:
      // a historical non-English or corrupted article must not bypass the policy
      // merely because it was consumed (or deferred) before the gate existed.
      // Extra IDs are previously attempted fresh documents that were deferred,
      // not consumed; they are intentional replay candidates, never fresh again.
      const pool = drainReplayPool(store, {
        target: replayCharTarget > 0 ? 0 : poolLimit,
        tokenTarget: replayCharTarget,
        extraIds: attemptedFreshIds,
      })
        .filter(reuseEligible)
        .filter((a) => !evalGuard?.contains?.(a));
      replayPoolSize = pool.length;
      if (needReplay) {
        replayRows = selectReplayRows(chosenFresh.map(rowForArticle), pool, {
          replayPercent: pct,
          maxRows: limit,
        });
        // Fresh wins the row budget; replay is trimmed to the remaining slots
        // so the snapshot never exceeds `limit` training rows.
        replayRows = replayRows.slice(0, Math.max(0, limit - rows.length));
      }
      if (needReplay && replayRows.length === 0) {
        replayZeroReason = pool.length ? "replay-selection-empty" : "no-eligible-replay-candidates";
      }
      const replayIds = new Set(replayRows.map((r) => r.articleId));
      for (const a of replayRows) {
        rows.push(rowForArticle(a, { corpusRole: "replay" }));
        retained += 1;
      }
      if (needValidation) {
        validationRows = selectValidationRows(pool, {
          validationBlocks,
          seqLen: validationSeqLen,
          excludeIds: replayIds,
        });
      }
    }
  }

  for (const a of validationRows) {
    rows.push(rowForArticle(a, { corpusRole: "validation" }));
    retained += 1;
  }

  // Source-level diversity is a training invariant, not an advisory metric.
  // Without this a single Wikipedia page can supply every fresh row in a run.
  const freshSourceTokens = new Map();
  for (const a of chosenFresh) {
    const key = a.fetchedContentHash || normalizeSourceUrl(a.sourceUrl) || a.articleId;
    freshSourceTokens.set(key, (freshSourceTokens.get(key) ?? 0) + estimateTokenCount(a.text));
  }
  const freshDistinctSources = freshSourceTokens.size;
  const freshTotalTokens = [...freshSourceTokens.values()].reduce((n, v) => n + v, 0);
  const freshTopSourceShare = freshTotalTokens
    ? Math.max(...freshSourceTokens.values()) / freshTotalTokens
    : 0;
  const trainingRows = rows.filter((row) => row.corpusRole !== "validation");
  const capped = applyDiversityCaps(trainingRows, {
    maxFallbackTokenShare: config.trainCorpusMaxFallbackTokenShare,
    maxSourceTokenShare: config.trainMaxSourceTokenShare,
    maxPublisherTokenShare: config.trainMaxPublisherTokenShare,
    maxUnitsPerSource: config.curatorMaxUnitsPerSource,
  });
  if (capped.removed.length) {
    const keptIds = new Set(capped.kept.map((row) => row.articleId));
    rows = rows.filter((row) => row.corpusRole === "validation" || keptIds.has(row.articleId));
    const keptTrainingIds = new Set(capped.kept.map((row) => row.articleId));
    const replayBeforeCap = replayRows.length;
    for (const list of [freshArticleIds]) {
      for (let i = list.length - 1; i >= 0; i -= 1) if (!keptTrainingIds.has(list[i])) list.splice(i, 1);
    }
    for (let i = replayRows.length - 1; i >= 0; i -= 1) {
      if (!keptTrainingIds.has(replayRows[i].articleId)) replayRows.splice(i, 1);
    }
    replayCapRemoved = replayBeforeCap - replayRows.length;
    fresh = freshArticleIds.length;
    retained = rows.filter((row) => row.corpusRole !== "train").length;
  }

  // Same-subject top-up after caps. The selector's original quota may have lost
  // rows to source/publisher/unit caps. Re-fill ONLY from unselected, normal
  // qualifying groups in the same subject, preserving every cap as a hard limit.
  if (config.trainSubjectBalanceEnabled && subjectBalance?.internal && !strictFreshOnly) {
    const currentTrainingRows = rows.filter((row) => row.corpusRole !== "validation");
    const selectedFreshIds = new Set(freshArticleIds);
    const currentFreshRows = currentTrainingRows.filter((row) => selectedFreshIds.has(row.articleId));
    const topUp = topUpBalancedFresh({
      trainingRows: currentTrainingRows,
      freshRows: currentFreshRows,
      candidateGroups: subjectBalance.internal.remainingGroups ?? [],
      balance: subjectBalance,
      limit,
      caps: {
        maxFallbackTokenShare: config.trainCorpusMaxFallbackTokenShare,
        maxSourceTokenShare: config.trainMaxSourceTokenShare,
        maxPublisherTokenShare: config.trainMaxPublisherTokenShare,
        maxUnitsPerSource: config.curatorMaxUnitsPerSource,
      },
    });
    if (topUp.addedRows.length) {
      const addedIds = new Set(topUp.addedRows.map((row) => row.articleId));
      rows = [...rows, ...topUp.addedRows];
      for (const id of addedIds) if (!freshArticleIds.includes(id)) freshArticleIds.push(id);
      fresh = freshArticleIds.length;
      // Reapply the same caps as a final hard check; compliant top-up should be
      // a no-op here. If not, remove the offending rows and report it.
      const recapped = applyDiversityCaps(rows.filter((row) => row.corpusRole !== "validation"), {
        maxFallbackTokenShare: config.trainCorpusMaxFallbackTokenShare,
        maxSourceTokenShare: config.trainMaxSourceTokenShare,
        maxPublisherTokenShare: config.trainMaxPublisherTokenShare,
        maxUnitsPerSource: config.curatorMaxUnitsPerSource,
      });
      if (recapped.removed.length) {
        const kept = new Set(recapped.kept.map((row) => row.articleId));
        const removed = new Set(recapped.removed.map((row) => row.articleId));
        rows = rows.filter((row) => row.corpusRole === "validation" || kept.has(row.articleId));
        freshArticleIds = freshArticleIds.filter((id) => !removed.has(id));
        fresh = freshArticleIds.length;
        topUp.capRejectedBySubject.afterTopUp = {
          sourceCap: (topUp.capRejectedBySubject.afterTopUp?.sourceCap ?? 0) + (recapped.removedByReason?.["source-cap"] ?? 0),
          publisherCap: (topUp.capRejectedBySubject.afterTopUp?.publisherCap ?? 0) + (recapped.removedByReason?.["publisher-cap"] ?? 0),
          sourceUnitCap: (topUp.capRejectedBySubject.afterTopUp?.sourceUnitCap ?? 0) + (recapped.removedByReason?.["source-unit-cap"] ?? 0),
        };
      }
    }
    subjectBalance.topUp = {
      phase: "pre-validation-character-estimate-caps",
      addedDocuments: topUp.addedDocuments,
      addedTokens: topUp.addedTokens,
      capRejectedBySubject: topUp.capRejectedBySubject,
    };
  }

  const finalFreshIdSet = new Set(freshArticleIds);
  const finalFreshRows = rows.filter((row) => finalFreshIdSet.has(row.articleId) && row.corpusRole !== "validation");
  const finalSubjectDistribution = summarizeSubjectDistribution(finalFreshRows);
  const finalSubjectBalance = config.trainSubjectBalanceEnabled
    ? summarizeSubjectBalance(subjectBalance, finalFreshRows)
    : null;
  return {
    rows,
    freshArticleIds,
    replayArticleIds: replayRows.map((r) => r.articleId),
    validationArticleIds: validationRows.map((r) => r.articleId),
    stats: {
      collected: rows.length,
      fresh,
      retained,
      replay: replayRows.length,
      validation: validationRows.length,
      estimatedReplayShare: (() => {
        const training = rows.filter((r) => r.corpusRole !== "validation");
        const total = training.reduce((n, r) => n + estimateTokenCount(r.text), 0);
        return total
          ? replayRows.reduce((n, r) => n + estimateTokenCount(r.text), 0) / total
          : 0;
      })(),
      freshDistinctSources,
      freshTopSourceShare,
      ...(config.trainSubjectBalanceEnabled
        ? {
            freshSubjectDistribution: finalSubjectDistribution,
            subjectBalance: finalSubjectBalance,
          }
        : {}),
      sourceCapRemoved: capped.removed.length,
      attemptedFreshExcluded,
      attemptedFreshIds: attemptedFreshIds.size,
      ...(strictFreshOnly
        ? {
            strictFresh: {
              candidateFreshArticles: strictCandidateFreshArticles,
              attemptedExcluded: strictAttemptedExcluded,
              ...strictDedupe.metrics,
              finalFreshArticles: chosenFresh.length,
              finalEstimatedTokens: chosenFresh.reduce((n, a) => n + estimateTokenCount(a.text), 0),
            },
          }
        : {}),
      replayShareOfTotalTokens: (() => {
        const training = rows.filter((r) => r.corpusRole !== "validation");
        const total = training.reduce((n, r) => n + estimateTokenCount(r.text), 0);
        return total
          ? replayRows.reduce((n, r) => n + estimateTokenCount(r.text), 0) / total
          : 0;
      })(),
      ...([...qualityExcludedReasons.values()].reduce((n, v) => n + v, 0) > 0
        ? {
            contentQualityExcluded: [...qualityExcludedReasons.values()].reduce((n, v) => n + v, 0),
            contentQualityExcludedReasons: Object.fromEntries(qualityExcludedReasons),
            contentQualityExcludedSamples: qualityExcludedSamples,
          }
        : {}),
      replayHealth: {
        targetPercent: pct,
        requestedPercent: Number(config.trainReplayRequestedPercent ?? pct),
        selectionEnabled: Boolean(config.trainReplaySelectionEnabled),
        eligiblePool: replayPoolSize,
        selectedRows: replayRows.length,
        selectedTokens: replayRows.reduce((n, r) => n + estimateTokenCount(r.text), 0),
        zeroReason: replayZeroReason,
        sourceCapRemoved: replayCapRemoved,
      },
    },
  };
}

function drainArticlePool(store, {
  consumed,
  replayOnlyOnly = false,
  requireTrainable = false,
  preferUnexposed = null,
}) {
  const preferred = [];
  const fallback = [];
  const priority = preferUnexposed instanceof Set && preferUnexposed.size > 0 ? preferUnexposed : null;
  let cursor = null;
  while (true) {
    const { items, nextCursor } = store.articlesPage({
      after: cursor,
      limit: 200,
      status: "REVIEWED",
      consumed,
      ...(replayOnlyOnly ? { replayOnly: true } : {}),
    });
    for (const article of items) {
      if (requireTrainable && !isTrainable(article)) continue;
      if (priority && !priority.has(article.articleId)) preferred.push(article);
      else fallback.push(article);
    }
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  if (!priority) return fallback;
  return [...preferred, ...fallback];
}

/**
 * Drain the replay reservoir using the independent `replayEligible` property.
 * Includes consumed REVIEWED rows and explicitly replay-eligible retired rows.
 * Fresh/trainable rows are not returned here.
 */
function drainReplayPool(store, { target = 0, tokenTarget = 0, extraIds = null, maxRecords = 50000 } = {}) {
  const out = [];
  const seen = new Set();
  let cursor = null;
  let guard = 0;
  let tokens = 0;
  while (out.length < maxRecords && (out.length < target || (tokenTarget > 0 && tokens < tokenTarget)) && guard++ < 400) {
    const source = typeof store.replayPoolPage === "function"
      ? store.replayPoolPage({ after: cursor, limit: 200 })
      : store.articlesPage({ after: cursor, limit: 200, replayEligibleOnly: true });
    const { items, nextCursor } = source;
    for (const article of items) {
      if (!(article.consumedAt || article.replayOnly === true)) continue;
      if (seen.has(article.articleId)) continue;
      seen.add(article.articleId);
      out.push(article);
      tokens += String(article.rawText ?? article.text ?? "").length;
      if (out.length >= maxRecords) break;
      if (target > 0 && tokenTarget <= 0 && out.length >= target) break;
      if (tokenTarget > 0 && tokens >= tokenTarget && target <= 0) break;
    }
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  // Include previously attempted fresh documents that were deferred rather
  // than consumed. They are valid replay candidates even though the store's
  // replayPoolPage does not yet classify them as replay.
  if (extraIds && typeof store.getArticle === "function") {
    for (const id of extraIds) {
      if (seen.has(id)) continue;
      const article = store.getArticle(id);
      if (!article) continue;
      seen.add(id);
      out.push(article);
    }
  }
  return out;
}

export function collectRawTextRowsFromArticles(
  store,
  {
    limit = config.snapshotLimit,
    includeConsumed = config.snapshotIncludeConsumed,
    replayPercent = 0,
    validationBlocks = 0,
    validationSeqLen = config.trainSeqLen,
    corpusMode = config.trainCorpusMode,
    minChars = config.trainCorpusMinChars,
    minSentenceRatio = config.trainCorpusMinSentenceRatio,
    commonLineDocs = config.trainCorpusCommonLineDocs,
    deferValidationPartition = false,
    supportedLanguages = config.trainSupportedLanguages,
    languageMinConfidence = config.trainLanguageMinConfidence,
    languageUnknownPolicy = config.trainLanguageUnknownPolicy,
    maxFallbackTokenShare = config.trainCorpusMaxFallbackTokenShare,
    maxSourceTokenShare = config.trainMaxSourceTokenShare,
    maxPublisherTokenShare = config.trainMaxPublisherTokenShare,
    mergeSourceRawText = config.trainMergeSourceRawText,
    historicalArticleIds = null,
    evalGuard = null,
    strictFreshOnly = false,
  } = {},
) {
  const historicallyExposed = historicalArticleIds instanceof Set
    ? historicalArticleIds
    : new Set(historicalArticleIds ?? []);
  const attemptedFreshIds = new Set();
  const contributionRows = typeof store.listContributions === "function"
    ? store.listContributions()
    : (Array.isArray(store.contributions) ? store.contributions : []);
  for (const record of contributionRows) for (const id of record?.freshArticleIds ?? []) attemptedFreshIds.add(id);
  const rawFreshPool = drainArticlePool(store, {
    consumed: false,
    requireTrainable: true,
    preferUnexposed: historicallyExposed.size > 0 ? historicallyExposed : null,
  }).filter((a) => !attemptedFreshIds.has(a.articleId));
  const rawStrictDedupe = strictFreshOnly
    ? strictDedupeFreshArticles(rawFreshPool)
    : { selected: rawFreshPool, metrics: { duplicateArticleIds: 0, duplicateContentHashes: 0, duplicateCanonicalUrls: 0 } };
  // Apply the same explicit content gates before slicing to the requested
  // target. Rejected quality candidates must not consume the fresh budget.
  const evaluateRawCandidate = (article, {
    role = "train",
    commonLines = new Set(),
    suppressRawText = false,
  } = {}) => {
    const reasons = [];
    if (role !== "validation") {
      const sourceText = article.text ?? article.rawText ?? "";
      const quality = assessContentQuality({ url: article.sourceUrl ?? "", title: article.title ?? "", text: sourceText });
      if (quality.decision !== "allow") {
        for (const reason of quality.reasons) reasons.push(`quality:${reason}`);
        return { ok: false, reasons };
      }
      if (config.trainRequireMissionFocus && !isTrainingFocusEligible(article)) {
        reasons.push("quality:mission-focus");
        return { ok: false, reasons };
      }
      if (config.trainRequireProseQuality && !isTrainingProseEligible({ sourceUrl: article.sourceUrl, title: article.title, text: sourceText })) {
        reasons.push("quality:training-prose");
        return { ok: false, reasons };
      }
    }
    const evaluateRow = (lines) => corpusRowForArticle(article, {
      mode: corpusMode,
      corpusRole: role,
      commonLines: lines,
      minChars,
      minSentenceRatio,
      suppressRawText,
      supportedLanguages,
      languageMinConfidence,
      languageUnknownPolicy,
    });
    let evaluation = evaluateRow(commonLines);
    // Common-line cleaning is a hygiene transform, not permission to erase a
    // candidate below the minimum training length. If cleaning would make the
    // raw text too short while the uncleaned raw text is substantive, retain the
    // original raw text and let the normal quality/language gates decide. This
    // prevents corpus-level state from manufacturing an empty row.
    const cleanedMinLength = evaluation.selected.source === "rawText" ? minChars : 20;
    if (commonLines.size > 0 && (!evaluation.row.text || evaluation.row.text.length < cleanedMinLength)) {
      evaluation = evaluateRow(new Set());
    }
    const { row, selected, gate } = evaluation;
    if (gate.decision === "reject") {
      reasons.push(`curation:${gate.gate ?? "unknown"}`);
      return { ok: false, reasons };
    }
    if (!row.languageEligible) {
      reasons.push(`language:${row.language || "und"}`);
      return { ok: false, reasons };
    }
    const minLength = selected.source === "rawText" ? minChars : 20;
    if (!row.text || row.text.length < minLength) {
      reasons.push("short");
      return { ok: false, reasons };
    }
    return { ok: true, row, selected, reasons };
  };

  const freshEligible = rawStrictDedupe.selected.filter((article) => {
    // Early quality gates are followed by the complete final evaluation below.
    // No target-sized prefix is used to construct common lines or source
    // representatives.
    const sourceText = article.text ?? article.rawText ?? "";
    const quality = assessContentQuality({ url: article.sourceUrl ?? "", title: article.title ?? "", text: sourceText });
    if (quality.decision !== "allow") return false;
    if (config.trainRequireMissionFocus && !isTrainingFocusEligible(article)) return false;
    if (config.trainRequireProseQuality && !isTrainingProseEligible({ sourceUrl: article.sourceUrl, title: article.title, text: sourceText })) return false;
    return true;
  });

  // Kept as the replay-budget seed only. It is deliberately NOT used for
  // common-line or representative-source construction.
  const freshPool = freshEligible.slice(0, limit);
  let retainedPool = [];
  let replayPool = [];
  let validationPool = [];

  if (includeConsumed && !strictFreshOnly) {
    const remaining = Math.max(0, limit - freshPool.length);
    retainedPool = drainReplayPool(store, { target: remaining, extraIds: attemptedFreshIds }).filter(reuseEligible);
    if (!deferValidationPartition && validationBlocks > 0 && retainedPool.length) {
      const pseudo = retainedPool.map((article) => ({
        articleId: article.articleId,
        text: article.rawText ?? article.text ?? "",
      }));
      const chosen = selectValidationRows(pseudo, { validationBlocks, seqLen: validationSeqLen });
      const ids = new Set(chosen.map((row) => row.articleId));
      validationPool = retainedPool.filter((article) => ids.has(article.articleId));
      retainedPool = retainedPool.filter((article) => !ids.has(article.articleId));
    }
  } else {
    const pct = strictFreshOnly ? 0 : Math.max(0, Math.min(99, Number(replayPercent) || 0));
    if (pct > 0 || validationBlocks > 0) {
      const poolLimit = Math.max(512, limit * 4);
      const freshChars = freshPool.reduce((n, a) => n + String(a.rawText ?? a.text ?? "").length, 0);
      const replayCharTarget = pct > 0 ? Math.ceil((freshChars * pct) / (100 - pct) * 1.25) : 0;
      const pool = drainReplayPool(store, {
        target: replayCharTarget > 0 ? 0 : poolLimit,
        tokenTarget: replayCharTarget,
        extraIds: attemptedFreshIds,
      })
        .filter(reuseEligible)
        .filter((a) => !evalGuard?.contains?.(a));
      if (pct > 0) {
        const chosen = selectReplayRows(
          freshPool.map((article) => ({ articleId: article.articleId, text: article.rawText ?? article.text ?? "" })),
          pool.map((article) => ({ articleId: article.articleId, text: article.rawText ?? article.text ?? "" })),
          { replayPercent: pct, maxRows: limit },
        );
        const ids = new Set(chosen.map((row) => row.articleId));
        replayPool = pool
          .filter((article) => ids.has(article.articleId))
          .slice(0, Math.max(0, limit - freshPool.length));
      }
      const replayIds = new Set(replayPool.map((article) => article.articleId));
      if (!deferValidationPartition && validationBlocks > 0) {
        const candidates = pool.filter((article) => !replayIds.has(article.articleId));
        const chosen = selectValidationRows(
          candidates.map((article) => ({ articleId: article.articleId, text: article.rawText ?? article.text ?? "" })),
          { validationBlocks, seqLen: validationSeqLen },
        );
        const ids = new Set(chosen.map((row) => row.articleId));
        validationPool = candidates.filter((article) => ids.has(article.articleId));
      }
    }
  }

  const sourceKey = (article) => canonicalSourceUrl(article) || captureIdentity(article) || article.articleId;
  // Common lines are a corpus-level statistic over the complete prefiltered
  // candidate population, not a provisional selection state. They are computed
  // once and do not change based on which candidates later survive selection.
  // Document identity is the canonical source URL/capture identity: re-crawled
  // or re-segmented copies of one source contribute to this state once, while
  // different source URLs remain distinct documents even when their text is
  // similar. Final row deduplication still runs by selected content hash.
  const candidatePools = [...freshEligible, ...retainedPool, ...replayPool, ...validationPool];
  const commonLineDocuments = [];
  const commonLineSources = new Set();
  for (const article of candidatePools) {
    const rawText = typeof article.rawText === "string" ? article.rawText : "";
    if (!rawText.trim()) continue;
    const source = sourceKey(article);
    if (commonLineSources.has(source)) continue;
    commonLineSources.add(source);
    commonLineDocuments.push(article);
  }
  const commonLines = commonLinesFromCounts(countCorpusLines(commonLineDocuments), { threshold: commonLineDocs });
  // Diagnostic population only: candidates that pass final text/language/gate
  // checks under common-line state before source suppression or content-hash
  // deduplication. It does not drive state or selection.
  let finalTextEligible = 0;
  for (const article of freshEligible) {
    if (evaluateRawCandidate(article, { commonLines }).ok) finalTextEligible += 1;
  }
  // A source gains a full-text representative only when one of its candidates
  // actually produces a selected raw-text row under the final rules. Rejected,
  // deduplicated and provenance-only candidates never become representatives.
  const representedRawSources = new Set();
  const consideredSources = new Set(candidatePools.map(sourceKey));
  const includedSources = new Set();
  const byHash = new Map();
  let rows = [];
  const freshArticleIds = [];
  const replayArticleIds = [];
  const validationArticleIds = [];
  const stats = {
    ...(strictFreshOnly
      ? {
          strictFresh: {
            candidateFreshArticles: rawFreshPool.length,
            attemptedExcluded: 0,
            ...rawStrictDedupe.metrics,
            finalFreshArticles: freshPool.length,
            finalEstimatedTokens: freshPool.reduce((n, a) => n + estimateTokenCount(a.rawText ?? a.text), 0),
          },
        }
      : {}),
    collected: 0,
    fresh: 0,
    retained: 0,
    replay: 0,
    validation: 0,
    estimatedReplayShare: 0,
    corpusMode,
    articlesConsidered: candidatePools.length,
    commonLineDocuments: commonLineDocuments.length,
    candidatesExamined: freshEligible.length,
    finalTextEligible,
    articlesIncluded: 0,
    articlesExcluded: 0,
    excludedByReason: {},
    deduplicatedArticles: 0,
    uniqueSourcesConsidered: consideredSources.size,
    uniqueSourcesIncluded: 0,
    usedSourceFraction: 0,
    estimatedTokens: 0,
    estimatedFreshTokens: 0,
    estimatedRetainedTokens: 0,
    estimatedReplayTokens: 0,
    estimatedValidationTokens: 0,
    rawTextRows: 0,
    fallbackRows: 0,
    rawTextSuppressedRows: 0,
    fallbackTokenShare: 0,
    languageDistribution: {},
    qualityDistribution: {},
    diversity: null,
    caps: null,
  };
  const bump = (key) => {
    stats.excludedByReason[key] = (stats.excludedByReason[key] ?? 0) + 1;
    stats.articlesExcluded += 1;
  };

  const addPool = (pool, role, roleIds, kind, maxRows = Number.POSITIVE_INFINITY) => {
    for (const article of pool) {
      if (kind === "fresh" && stats.fresh >= maxRows) break;
      const source = sourceKey(article);
      const suppressRawText = Boolean(mergeSourceRawText && representedRawSources.has(source));
      const prepared = evaluateRawCandidate(article, { role, commonLines, suppressRawText });
      if (!prepared.ok) {
        for (const reason of prepared.reasons) bump(reason);
        continue;
      }
      const { row, selected } = prepared;
      if (row.rawTextSuppressed) stats.rawTextSuppressedRows += 1;
      const existing = byHash.get(row.contentHash);
      if (existing) {
        if (role === "validation") {
          bump("validation-duplicate");
          continue;
        }
        existing.sourceArticleIds = existing.sourceArticleIds ?? [existing.articleId];
        if (!existing.sourceArticleIds.includes(article.articleId)) existing.sourceArticleIds.push(article.articleId);
        // Role-ID collections describe actual selected rows only. Duplicate
        // provenance stays on the row's sourceArticleIds and must not be
        // consumed, deferred, or counted as if it had its own row.
        stats.deduplicatedArticles += 1;
        continue;
      }
      byHash.set(row.contentHash, row);
      rows.push(row);
      roleIds.push(article.articleId);
      if (mergeSourceRawText && selected.source === "rawText") representedRawSources.add(source);
      includedSources.add(source);
      stats.articlesIncluded += 1;
      if (selected.source === "rawText") stats.rawTextRows += 1;
      else stats.fallbackRows += 1;
      const tokens = estimateTokenCount(row.text);
      stats.estimatedTokens += tokens;
      if (kind === "fresh") {
        stats.fresh += 1;
        stats.estimatedFreshTokens += tokens;
      } else if (kind === "retained") {
        stats.retained += 1;
        stats.estimatedRetainedTokens += tokens;
      } else if (kind === "replay") {
        stats.replay += 1;
        stats.estimatedReplayTokens += tokens;
      } else if (kind === "validation") {
        stats.validation += 1;
        stats.estimatedValidationTokens += tokens;
      }
    }
  };

  // Continue through the full final filter pipeline until the requested
  // number of fresh rows is actually selected. The intermediate freshPool is
  // still used for replay sizing, but it cannot cap final selection or shape
  // common-line/representative state. A source representative is recorded only
  // after one of its candidates actually contributes a selected raw-text row,
  // so rejected or provenance-only candidates never suppress later candidates.
  addPool(freshEligible, "train", freshArticleIds, "fresh", limit);
  if (stats.strictFresh) {
    stats.strictFresh.finalFreshArticles = freshArticleIds.length;
    stats.strictFresh.finalEstimatedTokens = freshArticleIds.reduce((n, id) => n + estimateTokenCount(store.getArticle(id)?.text ?? ""), 0);
  }
  addPool(retainedPool, "train", [], "retained");
  addPool(replayPool, "replay", replayArticleIds, "replay");
  addPool(validationPool, "validation", validationArticleIds, "validation");

  const beforeCaps = rows.length;
  const capped = applyDiversityCaps(rows, {
    maxFallbackTokenShare,
    maxSourceTokenShare,
    maxPublisherTokenShare,
  });
  rows = capped.kept;
  if (capped.removed.length) {
    const keptIds = new Set(rows.map((row) => row.articleId));
    for (const [ids, list] of [
      [freshArticleIds, freshArticleIds],
      [replayArticleIds, replayArticleIds],
      [validationArticleIds, validationArticleIds],
    ]) {
      for (let i = list.length - 1; i >= 0; i -= 1) if (!keptIds.has(list[i])) list.splice(i, 1);
    }
    for (const [reason, count] of Object.entries(capped.removedByReason)) {
      stats.excludedByReason[reason] = (stats.excludedByReason[reason] ?? 0) + count;
      stats.articlesExcluded += count;
    }
  }
  stats.caps = { beforeCaps, afterCaps: rows.length, removed: capped.removed.length, removedByReason: capped.removedByReason };

  stats.collected = rows.length;
  stats.uniqueSourcesIncluded = includedSources.size;
  stats.usedSourceFraction = consideredSources.size ? includedSources.size / consideredSources.size : 0;
  const trainingTokens = rows
    .filter((row) => row.corpusRole !== "validation")
    .reduce((total, row) => total + estimateTokenCount(row.text), 0);
  stats.estimatedReplayShare = trainingTokens ? stats.estimatedReplayTokens / trainingTokens : 0;
  const diversity = computeCorpusDiversity(rows);
  stats.diversity = diversity;
  stats.fallbackTokenShare = diversity.totalTokensEstimated
    ? diversity.qualityTiers.find((tier) => tier.key === "fallback")?.share ?? 0
    : 0;
  stats.languageDistribution = Object.fromEntries(diversity.languages.map((entry) => [entry.key, entry.tokens]));
  stats.qualityDistribution = Object.fromEntries(diversity.qualityTiers.map((entry) => [entry.key, entry.tokens]));

  return {
    rows,
    freshArticleIds,
    replayArticleIds,
    validationArticleIds,
    stats,
  };
}

function writeChunk(ws, chunk) {
  return new Promise((resolve, reject) => {
    ws.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
}

function finishStream(ws) {
  return new Promise((resolve, reject) => {
    ws.once("finish", resolve);
    ws.once("error", reject);
    ws.end();
  });
}

/**
 * Bake rows into an immutable snapshot and register its manifest.
 *
 * Rows are streamed to a temp file while a running SHA-256 is computed, then
 * atomically renamed to the hash-addressed final name. Peak memory stays flat
 * (one row at a time) rather than materialising the whole serialized corpus.
 * Returns the manifest (registry), the on-disk artifact, and guard outcomes.
 */
export async function buildSnapshot({
  registry,
  rowsRaw,
  source = "store",
  dir = config.paths.snapshots,
  evalGuard = null,
  freshArticleIds = null,
  replayArticleIds = null,
  validationArticleIds = null,
  partition = null,
  corpusMode = config.trainCorpusMode,
  corpusPolicy = "fresh-delta",
  corpusStats = null,
  selectionVersion = "training-selection-v2",
  strictFreshOnly = false,
  selectionMetrics = null,
}) {
  await mkdir(dir, { recursive: true });

  let excluded = [];
  let rows = rowsRaw;
  if (evalGuard) {
    const res = evalGuard.filter(rows);
    rows = res.kept;
    excluded = res.excluded;
  }

  const datasetId = registry.nextDatasetId();
  const tmpFile = path.join(dir, `${datasetId}.tmp`);
  const hash = createHash("sha256");
  const articleIds = [];
  const byImportance = { Normal: 0, Important: 0, Critical: 0 };
  const byDomain = new Map();
  let syntheticCount = 0;

  const ws = createWriteStream(tmpFile);
  try {
    for (const r of rows) {
      // One canonical line per article; the concatenation of these lines IS the
      // immutable artifact (and therefore the dataset hash).
      const line = `${JSON.stringify(r)}\n`;
      hash.update(line, "utf8");
      articleIds.push(r.articleId);
      if (r.importance in byImportance) byImportance[r.importance] += 1;
      byDomain.set(r.domain, (byDomain.get(r.domain) ?? 0) + 1);
      if (r.origin === "synthetic") syntheticCount += 1;
      await writeChunk(ws, line);
    }
    await finishStream(ws);
  } catch (err) {
    ws.destroy();
    if (existsSync(tmpFile)) unlinkSync(tmpFile);
    throw err;
  }

  const digest = hash.digest("hex");
  const datasetVersion = digest.slice(0, 12);
  const file = path.join(dir, `${datasetId}-${datasetVersion}.jsonl`);
  // Hash-addressed name ⇒ identical content already on disk is the same artifact.
  if (existsSync(file)) unlinkSync(tmpFile);
  else renameSync(tmpFile, file);

  // Which rows were newly-collected (previously unconsumed) at bake time. These
  // alone drive consumption/deferral bookkeeping; every `articleId` is still
  // part of the trained corpus. Absent (e.g. an injected rowsRaw), the whole
  // set is treated as fresh, matching the historical delta-only behaviour.
  let partitionSummary = null;
  if (partition) {
    const splitsDir = path.join(dir, "splits");
    await mkdir(splitsDir, { recursive: true });
    const assignmentFile = path.join(splitsDir, `${datasetId}-${datasetVersion}.json`);
    const assignment = {
      schema: "sma/partition-assignment@1",
      datasetId,
      datasetVersion,
      policyVersion: partition.policyVersion,
      clusterPolicyVersion: partition.clusterPolicyVersion,
      splitSeed: partition.splitSeed,
      splitHash: partition.splitHash,
      targetTokens: partition.targetTokens,
      requestedTargetTokens: partition.requestedTargetTokens,
      assignments: partition.assignments,
      clusters: partition.clusters,
      nearDuplicatePairs: partition.nearDuplicatePairs,
      exposure: partition.exposure,
      stats: partition.stats,
    };
    const assignmentBytes = `${JSON.stringify(assignment, null, 2)}\n`;
    await writeFile(assignmentFile, assignmentBytes, "utf8");
    const assignmentHash = createHash("sha256").update(assignmentBytes).digest("hex");
    partitionSummary = {
      policyVersion: partition.policyVersion,
      clusterPolicyVersion: partition.clusterPolicyVersion,
      splitSeed: partition.splitSeed,
      splitHash: partition.splitHash,
      targetTokens: partition.targetTokens,
      requestedTargetTokens: partition.requestedTargetTokens,
      assignmentFile,
      assignmentFileHash: assignmentHash,
      exposure: partition.exposure,
      stats: partition.stats,
      clusterCount: partition.clusters.length,
      nearDuplicatePairCount: partition.nearDuplicatePairs.length,
    };
  }

  const keptIds = new Set(articleIds);
  const freshIds = freshArticleIds
    ? freshArticleIds.filter((id) => keptIds.has(id))
    : articleIds;
  const replayIds = (replayArticleIds ?? []).filter((id) => keptIds.has(id));
  const validationIds = (validationArticleIds ?? []).filter((id) => keptIds.has(id));

  const selectionHash = createHash("sha256")
    .update(JSON.stringify({ version: selectionVersion, freshIds, replayIds, validationIds }), "utf8")
    .digest("hex");
  const manifest = await registry.createSnapshot({
    datasetId,
    datasetVersion,
    source,
    recordCount: rows.length,
    articleCount: rows.length,
    syntheticCount,
    syntheticShare: rows.length ? syntheticCount / rows.length : 0,
    byImportance,
    file,
    hash: digest,
    categories: Object.fromEntries([...byDomain.entries()]),
    articleIds,
    freshArticleIds: freshIds,
    replayArticleIds: replayIds,
    validationArticleIds: validationIds,
    leakExcluded: excluded.map((r) => r.contentHash),
    leakGuard: evalGuard?.stats ? evalGuard.stats() : null,
    corpusMode,
    corpusPolicy,
    corpusStats,
    corpusDiversity: corpusStats?.diversity ?? null,
    partition: partitionSummary,
    builderVersion: "snapshot-article-v2",
    selectionVersion,
    selectionHash,
    strictFreshOnly: Boolean(strictFreshOnly),
    selectionMetrics: selectionMetrics ?? corpusStats?.strictFresh ?? null,
    articleContentHashes: rows.map((r) => contentHash(r.text)),
    articleCanonicalUrls: rows.map((r) => r.canonicalSourceUrl ?? null),
  });
  return { manifest, file, rows, excluded, datasetVersion, hash: digest };
}

export const snapshotRowReader = {
  async read(file) {
    const out = [];
    if (!existsSync(file)) throw new Error(`snapshot file missing: ${file}`);
    const rl = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const raw of rl) {
      if (!raw.trim()) continue;
      try {
        out.push(JSON.parse(raw));
      } catch {
        /* skip corrupt tail */
      }
    }
    return out;
  },
};

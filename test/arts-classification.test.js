import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { OllamaClient } from "../src/services/ollama-client.js";
import { Curator } from "../src/services/curator.js";
import { ArticleStore } from "../src/storage/article-store.js";
import { isTrainable } from "../src/domain/article.js";
import { applyDiversityCaps } from "../src/dataset/diversity.js";
import {
  collectRowsFromArticles,
  parseSubjectMix,
  selectSubjectBalancedGroups,
  summarizeSubjectBalance,
  TRAINING_SUBJECTS,
  trainingSubject,
} from "../src/dataset/snapshot.js";

const tmp = () => path.join(mkdtempSync(path.join(tmpdir(), "sma-arts-class-")));

const ARTS_TEXT = [
  "Impressionism began in France in the late nineteenth century as painters turned toward direct observation of light and atmosphere.",
  "Artists such as Claude Monet, Camille Pissarro and Berthe Morisot used broken brushwork and luminous colour to record fleeting effects.",
  "The movement challenged academic painting by treating everyday scenes and open-air landscapes as serious subjects for exhibition.",
  "Its critics initially used the term as an insult, but the independent exhibitions later established impressionism as a lasting modern tradition.",
].join(" ");

const OTHER_TEXT = [
  "A municipal council approved a transport budget after a public consultation on bus frequencies and road maintenance.",
  "The proposal allocates funds to evening services, accessibility improvements and repairs at several neighbourhood interchanges.",
  "Officials said the programme will be reviewed after twelve months using ridership counts and operating costs.",
].join(" ");

test("curator vocabulary permits arts and preserves the existing subject labels", async () => {
  const client = new OllamaClient({ fixture: true });
  let systemPrompt = "";
  client.chat = async ({ messages }) => {
    systemPrompt = messages.find((m) => m.role === "system")?.content ?? "";
    return { text: JSON.stringify([{ text: ARTS_TEXT, domain: "arts" }]) };
  };

  const units = await client.clean(ARTS_TEXT);

  for (const label of ["science", "tech", "history", "general", "fiction", "howto", "arts"]) {
    assert.match(systemPrompt, new RegExp(`\\b${label}\\b`), `${label} must remain in the curator vocabulary`);
  }
  assert.equal(units.length, 1);
  assert.equal(units[0].domain, "arts");
});

test("classification is content-based even when the same source URL is reused", async () => {
  const curator = new Curator({
    ollama: {
      clean: async (text) => [{ text, domain: /impressionism/i.test(text) ? "arts" : "general" }],
    },
  });
  const calls = [];
  curator.ingestArticleText = async (args) => {
    calls.push(args);
    return { articleId: `art_${calls.length}` };
  };

  const sourceUrl = "https://www.tate.org.uk/art/art-terms/i/impressionism";
  await curator.processRaw(ARTS_TEXT, { source: "www.tate.org.uk", sourceUrl });
  await curator.processRaw(OTHER_TEXT, { source: "www.tate.org.uk", sourceUrl });

  assert.deepEqual(calls.map((c) => c.domain), ["arts", "general"]);
  assert.ok(calls.every((c) => c.sourceUrl === sourceUrl));
});

test("arts normalises deterministically while unknown and ambiguous labels stay safe", () => {
  assert.ok(TRAINING_SUBJECTS.includes("arts"));
  assert.equal(trainingSubject("arts"), "arts");
  assert.equal(trainingSubject("fine arts"), "arts");
  assert.equal(trainingSubject("visual arts"), "arts");
  assert.equal(trainingSubject("arts & communications"), "arts");
  assert.equal(trainingSubject("art history"), "history");
  assert.equal(trainingSubject("underwater basket weaving"), "general");
});

test("arts persists through approval and enters fresh collection without mutating older reviews", async () => {
  const dir = tmp();
  const store = await ArticleStore.open(dir);

  const older = await store.ingestArticle({ text: OTHER_TEXT, domain: "general" });
  await store.recordReview({ articleId: older.articleId, verdict: "approve", authority: "human" });
  const olderBefore = structuredClone(store.getArticle(older.articleId));

  const arts = await store.ingestArticle({
    text: ARTS_TEXT,
    domain: "arts",
    sourceUrl: "https://www.tate.org.uk/art/art-terms/i/impressionism",
  });
  assert.equal(arts.domain, "arts");
  assert.equal(arts.category, "arts");

  await store.recordReview({ articleId: arts.articleId, verdict: "approve", authority: "human" });
  const approved = store.getArticle(arts.articleId);
  assert.equal(approved.domain, "arts");
  assert.equal(isTrainable(approved), true);

  const collected = collectRowsFromArticles(store, { limit: 10 });
  assert.ok(collected.rows.some((row) => row.articleId === arts.articleId && row.domain === "arts"));
  assert.deepEqual(store.getArticle(older.articleId), olderBefore, "new arts classification must not alter reviewed articles");

  await store.close();
  const reopened = await ArticleStore.open(dir);
  assert.equal(reopened.getArticle(arts.articleId).domain, "arts");
  assert.equal(reopened.getArticle(older.articleId).domain, "general");
  await reopened.close();
});

test("arts remains selectable and ready under the production subject mix and caps", () => {
  const mix = parseSubjectMix("general:35,history:17.5,science:15,technology:20,society:5,arts:7.5");
  const targets = { general: 14, history: 7, science: 6, technology: 8, society: 2, arts: 3 };
  const groups = [];
  let order = 0;
  for (const [bucket, count] of Object.entries(targets)) {
    for (let i = 0; i < count; i += 1) {
      const id = `${bucket}_${i}`;
      groups.push({
        bucket,
        tokens: 500,
        order: order++,
        articles: [{
          articleId: `art_${id}`,
          text: "x".repeat(2000),
          domain: bucket,
          sourceUrl: `https://${id}.example/article`,
          fetchedContentHash: `hash_${id}`,
          sourceId: `source_${id}`,
          publisherId: `publisher_${id}`,
        }],
      });
    }
  }

  const balanced = selectSubjectBalancedGroups(groups, {
    targetDocuments: 40,
    targetTokens: 20000,
    mix,
    limit: 100,
    strict: true,
  });
  assert.equal(balanced.subjects.arts.selectedDocuments, 3);
  assert.equal(balanced.missingDocuments, 0);

  const summary = summarizeSubjectBalance(balanced, balanced.articles);
  assert.equal(summary.subjects.arts.selectedDocuments, 3);
  assert.equal(summary.subjects.arts.missingDocuments, 0);

  const capped = applyDiversityCaps(balanced.articles, {
    maxSourceTokenShare: 0.1,
    maxPublisherTokenShare: 0.1,
    maxUnitsPerSource: 2,
  });
  assert.equal(capped.kept.length, balanced.articles.length);
  assert.ok(capped.kept.some((row) => trainingSubject(row.domain) === "arts"));
});

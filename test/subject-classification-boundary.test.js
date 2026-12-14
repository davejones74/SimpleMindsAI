import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ArticleStore } from "../src/storage/article-store.js";
import { rowForArticle, summarizeSubjectDistribution, trainingSubject } from "../src/dataset/snapshot.js";

test("smart home and smart technology do not fall into arts", () => {
  assert.equal(trainingSubject("smart home"), "general");
  assert.equal(trainingSubject("smart-home"), "general");
  assert.equal(trainingSubject("smart home devices"), "general");
  assert.equal(trainingSubject("smart technology"), "technology");
});

test("unrelated words containing art/law/tech substrings are not misclassified", () => {
  assert.equal(trainingSubject("cart"), "general");
  assert.equal(trainingSubject("chart"), "general");
  assert.equal(trainingSubject("party"), "general");
  assert.equal(trainingSubject("article"), "general");
  assert.equal(trainingSubject("partnership"), "general");
  assert.equal(trainingSubject("partners"), "general");
  assert.equal(trainingSubject("earth"), "general");
  assert.equal(trainingSubject("quartz"), "general");
  assert.equal(trainingSubject("cartesian-coordinate-robot"), "general");
  assert.equal(trainingSubject("operating-system"), "general");
  assert.equal(trainingSubject("it operations"), "general");
  assert.equal(trainingSubject("comedy"), "general");
  assert.equal(trainingSubject("artificial intelligence"), "technology");
  assert.equal(trainingSubject("artificial intelligence models"), "technology");
  assert.equal(trainingSubject("metaphysics"), "general");
  assert.equal(trainingSubject("astrology"), "general");
  assert.equal(trainingSubject("technique"), "general");
  assert.equal(trainingSubject("chemise"), "general");
  assert.equal(trainingSubject("literal"), "general");
  assert.equal(trainingSubject("biotechnique"), "general");
  assert.equal(trainingSubject("comedic"), "general");
  assert.equal(trainingSubject("arté"), "general");
});

test("genuine art, artist, museum and music phrases remain arts", () => {
  for (const label of [
    "art",
    "arts",
    "fine arts",
    "visual arts",
    "art gallery",
    "artist",
    "artists",
    "artistic",
    "artwork",
    "artworks",
    "museum",
    "museums",
    "painting",
    "sculpture",
    "music",
    "music theory",
    "classical music",
    "musician",
    "musicoin.org",
    "literature",
    "philosophy",
    "religion",
    "film",
    "photography",
    "fiction",
    "poetry",
    "theater",
    "arts and entertainment",
    "literary",
    "artifact",
    "artifacts",
    "filmmaker",
    "nonfiction",
    "poetic",
    "drama",
    "cinema",
    "artsy",
    "artful",
    "café-art",
    "literate",
    "cinemas",
    "dramas",
    "dramatic",
    "dancing",
    "dancer",
    "operas",
  ]) {
    assert.equal(trainingSubject(label), "arts", `${label} should remain arts`);
  }
});

test("existing subject classifications remain stable where expected", () => {
  assert.equal(trainingSubject("history"), "history");
  assert.equal(trainingSubject("art history"), "history");
  assert.equal(trainingSubject("ancient history"), "history");
  assert.equal(trainingSubject("archaeology"), "history");
  assert.equal(trainingSubject("biography"), "history");
  assert.equal(trainingSubject("science"), "science");
  assert.equal(trainingSubject("astronomy"), "science");
  assert.equal(trainingSubject("neuroscience"), "science");
  assert.equal(trainingSubject("astro-ph.GA"), "science");
  assert.equal(trainingSubject("telemedicine research"), "science");
  assert.equal(trainingSubject("biochemistry"), "science");
  assert.equal(trainingSubject("microbiology"), "science");
  assert.equal(trainingSubject("neurobiology"), "science");
  assert.equal(trainingSubject("astrobiology"), "science");
  assert.equal(trainingSubject("geophysics"), "science");
  assert.equal(trainingSubject("biophysics"), "science");
  assert.equal(trainingSubject("electrochemistry"), "science");
  assert.equal(trainingSubject("biochem"), "science");
  assert.equal(trainingSubject("chem"), "science");
  assert.equal(trainingSubject("technology"), "technology");
  assert.equal(trainingSubject("computer science"), "technology");
  assert.equal(trainingSubject("techdirt"), "technology");
  assert.equal(trainingSubject("bioengineering"), "technology");
  assert.equal(trainingSubject("vintagecomputerforum.org"), "technology");
  assert.equal(trainingSubject("softwares"), "technology");
  assert.equal(trainingSubject("blockchains"), "technology");
  assert.equal(trainingSubject("politics"), "society");
  assert.equal(trainingSubject("businessinsider.com"), "society");
  assert.equal(trainingSubject("law"), "society");
  assert.equal(trainingSubject("lawmakers"), "society");
  assert.equal(trainingSubject("lawsuit"), "society");
  assert.equal(trainingSubject("lawsuits"), "society");
  assert.equal(trainingSubject("lawfully"), "society");
  assert.equal(trainingSubject("lawless"), "society");
  assert.equal(trainingSubject("education"), "society");
  assert.equal(trainingSubject("random-domain"), "general");
  assert.equal(trainingSubject("howto"), "general");
});

test("historical consumption records remain unchanged when classification changes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-subject-history-"));
  const store = await ArticleStore.open(dir);
  const text = [
    "A smart home device report describes annual revenue, product lines and regional sales for a consumer electronics manufacturer.",
    "The document discusses distribution channels, manufacturing costs and the company's outlook for connected household appliances.",
    "It is a corporate financial report rather than an article about visual art, artists or museum collections.",
  ].join(" ");
  const article = await store.ingestArticle({
    text,
    domain: "smart home",
    sourceUrl: "https://www.midea-group.com/annual-report.pdf",
  });
  await store.recordReview({ articleId: article.articleId, verdict: "approve", authority: "human" });
  await store.markConsumed([article.articleId], { runId: "run-test" });

  const beforeArticle = structuredClone(store.getArticle(article.articleId));
  const beforeConsumption = structuredClone(store.consumption);

  assert.equal(trainingSubject(beforeArticle.domain), "general");
  const row = rowForArticle(beforeArticle);
  assert.equal(row.domain, "smart home");
  assert.equal(summarizeSubjectDistribution([row]).documents.arts, 0);
  assert.equal(summarizeSubjectDistribution([row]).documents.general, 1);
  assert.deepEqual(store.getArticle(article.articleId), beforeArticle);
  assert.deepEqual(store.consumption, beforeConsumption);

  await store.close();
});

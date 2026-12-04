import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApolloServer } from "@apollo/server";
import { ArticleStore } from "../src/storage/article-store.js";
import { resolvers } from "../src/graphql/resolvers.js";

const typeDefs = readFileSync(new URL("../src/graphql/schema.graphql", import.meta.url), "utf8");

test("ordinary GraphQL article paths never expose rawText", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sma-graphql-projection-"));
  const store = await ArticleStore.open(dir);
  const server = new ApolloServer({ typeDefs, resolvers });
  await server.start();
  try {
    const reviewed = await store.ingestArticle({
      text: "A reviewed graphql article with enough coherent prose for ordinary access.",
      domain: "general",
      rawText: "REVIEWED RAW SOURCE MUST NOT LEAK",
      model: "projection-test",
    });
    await store.recordReview({ articleId: reviewed.articleId, verdict: "approve", authority: "human" });

    const pending = await store.ingestArticle({
      text: "A pending graphql article with enough coherent prose for ordinary access.",
      domain: "general",
      rawText: "PENDING RAW SOURCE MUST NOT LEAK",
    });
    await store.requestReview(pending.articleId);

    const result = await server.executeOperation({
      query: `query($id:ID!) {
        article(articleId: $id) { articleId text model rawText }
        articles(limit: 10) { items { articleId text model rawText } }
        trainableArticles(limit: 10) { items { articleId text rawText } }
        reviewQueue(limit: 10) { items { articleId text rawText } }
      }`,
      variables: { id: reviewed.articleId },
    }, { contextValue: { store, registry: null } });

    assert.equal(result.body.kind, "single");
    assert.equal(result.body.singleResult.errors, undefined);
    const data = result.body.singleResult.data;
    assert.equal(data.article.articleId, reviewed.articleId);
    assert.equal(data.article.text, reviewed.text);
    assert.equal(data.article.model, "projection-test");
    assert.equal(data.article.rawText, null);
    for (const page of [data.articles, data.trainableArticles, data.reviewQueue]) {
      assert.ok(Array.isArray(page.items));
      for (const item of page.items) {
        assert.equal(item.rawText, null, "ordinary GraphQL article lists must not expose rawText");
        assert.equal(typeof item.text, "string");
        assert.ok(item.articleId);
      }
    }
    assert.deepEqual(data.articles.items.map((a) => a.articleId).sort(), [reviewed.articleId, pending.articleId].sort());
    assert.deepEqual(data.trainableArticles.items.map((a) => a.articleId), [reviewed.articleId]);
    assert.deepEqual(data.reviewQueue.items.map((a) => a.articleId), [pending.articleId]);
  } finally {
    await server.stop();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

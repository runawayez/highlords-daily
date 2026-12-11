import { decision } from "../editorial/audit.mjs";
import {
  breakingFloor,
  isBreaking,
  remapToFocus,
  clusterCoversCategory,
} from "../editorial/breaking.mjs";
import { editorialFamily } from "../editorial/balance.mjs";
import { detectScoreScale } from "../editorial/score-scale.mjs";
import {
  copyMatchesArticle,
  sharedTokens,
} from "../editorial/answer-alignment.mjs";
import {
  hasSportsEvidence,
  isSportsCategory,
} from "../editorial/sports-evidence.mjs";
import { enforceCopyProvenance } from "../editorial/provenance.mjs";
import { limitCopy } from "../editorial/source-text.mjs";
import { recoverLocalizedCopy } from "./localized-copy.mjs";
import { requestChat, itemsSchema } from "./ollama-client.mjs";
import { DiskCache, digest } from "../utils/storage.mjs";
import { count } from "../engine/metrics.mjs";
import { hasOllamaModel } from "../utils/ollama-model.mjs";
import { sourceSummary } from "../editorial/summary.mjs";
import { categories, config, profile, publication } from "../config.mjs";

async function chatJson(
  system,
  user,
  timeout = 120000,
  schema = "json",
  purpose = "curation",
) {
  return requestChat(system, user, { timeoutMs: timeout, schema, purpose });
}

export async function ensureOllama() {
  let response;
  try {
    response = await fetch(`${config.ollamaHost}/api/tags`, {
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    throw new Error(
      `Ollama não está respondendo em ${config.ollamaHost}. Execute: ollama serve`,
    );
  }

  if (!response.ok)
    throw new Error(`Ollama respondeu HTTP ${response.status}.`);
  const data = await response.json();
  const models = Array.isArray(data.models)
    ? data.models.map((model) => model.name)
    : [];
  const available = hasOllamaModel(models, config.ollamaModel);
  if (!available)
    throw new Error(
      `Modelo ${config.ollamaModel} não encontrado. Execute: ollama pull ${config.ollamaModel}`,
    );
  config.ollamaModelDigest =
    data.models?.find((model) =>
      hasOllamaModel([model.name], config.ollamaModel),
    )?.digest || null;
}

const taxonomy = categories
  .map(
    (category) =>
      `- ${category.slug}: ${category.name} — ${category.description}`,
  )
  .join("\n");
const validSlugs = new Set(categories.map((category) => category.slug));
const validSlugList = categories.map((category) => category.slug).join(", ");

const localeBrief = `
LOCALIZAÇÃO DA EDIÇÃO:
- idioma/locale de saída: ${config.language};
- contexto editorial do leitor: ${config.editorialContext};
- região editorial: ${config.region}; cobertura: ${config.coverage.join(", ")};
- publicação: ${publication.name};
- todo texto editorial visível ao leitor deve soar natural para esse locale, incluindo ortografia, vocabulário, terminologia e tom regional;
- traduza headline, summary e tags de toda fonte estrangeira para o idioma da edição; título da edição, introdução, nomes de seções e rótulos de interface também devem usar esse idioma;
- preserve fatos, marcas, nomes próprios e valores originais;
- NÃO converta moedas, preços ou unidades inventando uma cotação. Se um preço estiver em moeda estrangeira, mantenha a moeda correta e deixe claro o mercado/contexto quando isso evitar uma interpretação errada;
- não sugira que preço, disponibilidade, legislação ou serviço valem para ${config.editorialContext} se a matéria não disser isso;
- adapte o enquadramento ao leitor de ${config.editorialContext} sem adicionar fatos que não estejam no material fornecido.

PERFIL EDITORIAL:
- perfil: ${profile.name} (${profile.key});
- objetivo: ${profile.description};
- tom: ${profile.tone};
- categorias prioritárias: ${profile.priorityCategories.length ? profile.priorityCategories.join(", ") : "nenhuma; equilíbrio geral"}.
`;

function key(value = "") {
  return String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " e ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function topicKey(value = "") {
  return key(value)
    .split(" ")
    .filter(Boolean)
    .slice(0, 12)
    .join("-")
    .slice(0, 160);
}

const categoryAliases = new Map();
for (const category of categories) {
  for (const alias of [
    category.slug,
    category.name,
    ...(category.aliases || []),
  ]) {
    const normalized = key(alias);
    if (normalized) categoryAliases.set(normalized, category.slug);
  }
}

function normalizeCategory(value) {
  const raw =
    value && typeof value === "object"
      ? (value.slug ??
        value.category ??
        value.categoria ??
        value.name ??
        value.nome)
      : value;
  if (raw == null) return null;
  const normalized = key(raw);
  if (
    !normalized ||
    [
      "null",
      "none",
      "nulo",
      "off topic",
      "fora do escopo",
      "rejeitar",
      "rejeitado",
    ].includes(normalized)
  )
    return null;
  if (validSlugs.has(String(raw).trim())) return String(raw).trim();
  return categoryAliases.get(normalized) || null;
}

function normalizeId(value) {
  if (Number.isFinite(Number(value))) return Number(value);
  const match = String(value ?? "").match(/\d+/);
  return match ? Number(match[0]) : NaN;
}

function normalizeScore(value) {
  if (typeof value === "number" && Number.isFinite(value))
    return Math.max(0, Math.min(10, value));
  const match = String(value ?? "")
    .replace(",", ".")
    .match(/-?\d+(?:\.\d+)?/);
  const number = match ? Number(match[0]) : 0;
  return Math.max(0, Math.min(10, Number.isFinite(number) ? number : 0));
}

function rowsFrom(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  for (const name of [
    "items",
    "results",
    "articles",
    "noticias",
    "news",
    "data",
    "analyses",
    "analises",
  ]) {
    if (Array.isArray(value[name])) return value[name];
    if (value[name] && typeof value[name] === "object") {
      const nested = Object.values(value[name]).filter(
        (item) => item && typeof item === "object",
      );
      if (nested.length) return nested;
    }
  }
  if (
    "id" in value &&
    ("category" in value || "categoria" in value || "score" in value)
  )
    return [value];
  return Object.values(value).filter(
    (item) =>
      item &&
      typeof item === "object" &&
      ("id" in item || "category" in item || "categoria" in item),
  );
}

function textField(row, names, fallback = "") {
  for (const name of names) {
    if (typeof row?.[name] === "string" && row[name].trim())
      return row[name].trim();
  }
  return fallback;
}

// Placeholders copied from the prompt example are not an answer; an equal
// topicKey would merge unrelated stories in deduplication.
const PROMPT_EXAMPLE_VALUES = new Set([
  "assunto-central",
  "assunto central",
  "tag",
]);
function withoutPromptExample(value) {
  const text = String(value || "").trim();
  return PROMPT_EXAMPLE_VALUES.has(text.toLowerCase()) ? "" : text;
}

function tagsField(row) {
  const value =
    row?.tags ?? row?.keywords ?? row?.palavrasChave ?? row?.palavras_chave;
  if (Array.isArray(value))
    return value
      .map((tag) => String(tag).trim())
      .filter(Boolean)
      .slice(0, 6);
  if (typeof value === "string")
    return value
      .split(/[,;|]/)
      .map((tag) => tag.trim())
      .filter(Boolean)
      .slice(0, 6);
  return [];
}

const exampleSlug = categories[0]?.slug || "geral";
const analysisSystem = `Você é o editor do ${publication.name}, uma newsletter diária local e configurável.
Analise TODAS as matérias recebidas e devolva somente JSON válido.
${localeBrief}
IMPORTANTE:
- os ids recebidos são LOCAIS deste lote e sempre formam uma sequência curta começando em 1; copie cada id exatamente como foi recebido;
- devolva EXATAMENTE um item para cada id recebido, inclusive rejeitados;
- as categorias abaixo são a fonte de verdade;
- focus é apenas uma pista editorial sobre a fonte, NUNCA evidência sobre o assunto da matéria;
- classifique pelo assunto CENTRAL do título e do texto, sem preencher categorias por obrigação;
- entrevistas musicais não são IA, séries de TV não são Games, ofertas e cupons não são inovação;
- eSports exige competição organizada de videogames: hardware para jogos não é eSports; esportes físicos são Esportes;
- lançamentos de notebooks são Hardware/Tecnologia, estreias da Netflix são Filmes e Séries/Entretenimento, emulação de videogames é Games; use somente o slug correspondente da taxonomia abaixo;
- promoções, anúncios de afiliados e listas de ofertas recebem category null;
- quando strictFocus for true, category deve estar dentro de focus; se nenhuma servir, use null;
- coveredByPublishers indica quantos veículos distintos cobrem o MESMO acontecimento. Valores acima de 3 indicam um grande acontecimento do dia: não o trate como notícia rotineira, avalie o impacto do fato e escolha a categoria que melhor descreve o assunto central dentro de focus;
- category deve ser SOMENTE um destes slugs: ${validSlugList}; ou null;
- headline, summary e topicKey devem falar EXCLUSIVAMENTE da matéria daquele id;
- duas matérias sobre o mesmo acontecimento devem receber topicKey igual ou muito parecido;
- não invente fatos.

CATEGORIAS CONFIGURADAS:
${taxonomy}

EDITORIAL:
- score 0–10 combina novidade, impacto, utilidade, relevância e interesse editorial. Use SEMPRE a escala de 0 a 10 (por exemplo 7.2); NUNCA use escala de 0 a 1 nem porcentagem;
- notícia válida e comum pode ficar entre 4 e 7; reserve 8–10 para grandes destaques;
- fora do escopo recebe category null e score 0;
- headline curta e natural em ${config.language};
- summary com 1 ou 2 frases curtas, idealmente 200 a 420 caracteres quando a fonte tiver contexto suficiente; nunca invente detalhes nem repita informação para atingir tamanho;
- tags com 2 a 6 termos específicos.

Retorne SOMENTE:
{"items":[{"id":1,"category":"${exampleSlug}","score":7.2,"topicKey":"assunto-central","headline":"Título fiel à matéria recebida","summary":"Resumo factual da matéria correspondente, no idioma de saída.","tags":["tag"]}]}`;

function payloadForBatch(batch) {
  return JSON.stringify(
    batch.map((article, index) => ({
      id: index + 1,
      source: article.source,
      language: article.language,
      coverage: article.coverage,
      country: article.country,
      focus: article.focus,
      strictFocus: Boolean(article.strictFocus),
      coveredByPublishers: article.breaking?.publishers || undefined,
      editorialGuardrail: article.editorialGuardrail || null,
      title: article.originalTitle,
      excerpt: article.excerpt,
      publishedAt: article.publishedAt,
    })),
  );
}

function rowLocalId(row) {
  return normalizeId(
    row?.id ??
      row?.articleId ??
      row?.article_id ??
      row?.noticiaId ??
      row?.noticia_id,
  );
}

// Everything the model wrote about the story itself: the only evidence of
// which story a row really describes.
function answerText(row) {
  return [
    textField(row, ["headline", "title", "titulo", "manchete"]),
    textField(row, ["summary", "resumo", "description", "descricao"]),
    textField(row, ["topicKey", "topic_key", "assunto", "storyKey"]),
    tagsField(row).join(" "),
  ]
    .join(" ")
    .replace(/[-_]+/g, " ")
    .trim();
}

// qwen3:4b skips an item and shifts every following answer by one id
// (reproduced on 2026-12-09 with the real model). Rows whose text matches the
// declared story keep their id; the others move to the only story in the batch
// they clearly describe, or are dropped (resolvedId null) for the retry.
export function resolveRowIds(rows, batch, outputLanguage = config.language) {
  const entries = rows.map((row) => {
    const localId = rowLocalId(row);
    const declared = batch[localId - 1];
    const text = answerText(row);
    const scores = batch.map((article, index) => ({
      id: index + 1,
      shared: sharedTokens(text, article).length,
    }));
    const ranked = [...scores].sort((x, y) => y.shared - x.shared);
    const [best, second] = ranked;
    const declaredShared = scores[localId - 1]?.shared || 0;
    // The row clearly describes another story: at least two words with it,
    // more than with any other story, and two more than with the declared
    // one (a shared "trailer" does not keep a Nicolas Cage answer on another
    // trailer story).
    const elsewhere =
      declared &&
      best &&
      best.id !== localId &&
      best.shared >= 2 &&
      best.shared > (second?.shared || 0) &&
      best.shared >= declaredShared + 2
        ? best.id
        : null;
    const aligned =
      !declared ||
      (!elsewhere &&
        copyMatchesArticle(declared, text, outputLanguage).aligned);
    return { row, localId, aligned, elsewhere, resolvedId: localId };
  });
  const claimed = new Set(
    entries
      .filter((entry) => entry.aligned && batch[entry.localId - 1])
      .map((entry) => entry.localId),
  );
  for (const entry of entries) {
    if (entry.aligned) continue;
    if (entry.elsewhere && !claimed.has(entry.elsewhere)) {
      claimed.add(entry.elsewhere);
      entry.resolvedId = entry.elsewhere;
    } else entry.resolvedId = null;
  }
  return entries;
}

export function parseBatch(parsed, batch) {
  const rows = rowsFrom(parsed);
  const byLocalId = new Map(
    batch.map((article, index) => [index + 1, article]),
  );
  const approved = [];
  const classified = [];
  const seenLocalIds = new Set();
  const matchedArticleIds = new Set();
  let invalidId = 0;
  let invalidCategory = 0;
  let strictMismatch = 0;
  let belowScore = 0;
  let mismatched = 0;
  // 10 when the model answered the whole batch on a 0-1 scale.
  const scoreScale = detectScoreScale(rows);
  if (scoreScale !== 1) count("analysisScoreRescaledBatches");

  const resolvedRows = resolveRowIds(rows, batch);
  for (const { row, localId: declaredId, resolvedId } of resolvedRows) {
    if (!byLocalId.has(declaredId)) {
      invalidId += 1;
      continue;
    }
    if (resolvedId == null) {
      // The answer talks about a story that is not in this batch (or repeats
      // one generic answer for several ids): drop it, the retry recovers it.
      mismatched += 1;
      count("analysisAnswerMismatch");
      decision(byLocalId.get(declaredId), "analysis", "answer-mismatch", {
        modelAnswer: answerText(row).slice(0, 160),
      });
      continue;
    }
    const localId = resolvedId;
    const article = byLocalId.get(localId);
    if (resolvedId !== declaredId) {
      count("analysisAnswerRealigned");
      decision(article, "analysis", "answer-realigned", {
        declaredId,
        resolvedId,
      });
    }
    if (seenLocalIds.has(localId)) continue;
    seenLocalIds.add(localId);
    matchedArticleIds.add(article.id);

    let category = normalizeCategory(
      row?.category ??
        row?.categoria ??
        row?.section ??
        row?.secao ??
        row?.slug,
    );
    let score = normalizeScore(
      row?.score ??
        row?.relevance ??
        row?.relevancia ??
        row?.rating ??
        row?.nota,
    );
    if (scoreScale !== 1 && score > 0) {
      decision(article, "analysis", "score-rescaled", {
        from: score,
        to: Math.min(10, Number((score * scoreScale).toFixed(2))),
      });
      score = Math.min(10, Number((score * scoreScale).toFixed(2)));
    }
    if (category && isSportsCategory(category) && !hasSportsEvidence(article)) {
      // The model's "esportes" label has no support in the source text: fall
      // back to the source's own non-sports desk, or drop the label.
      const fallback = (article.focus || []).find(
        (slug) =>
          !isSportsCategory(slug) &&
          categories.some((item) => item.slug === slug),
      );
      decision(article, "analysis", "sports-without-evidence", {
        category,
        fallback: fallback || null,
      });
      category = fallback || null;
    }
    if (!category && isBreaking(article)) {
      // A multi-publisher event is never a null/offer: use the source's desk.
      category = remapToFocus(article, categories);
      if (category)
        decision(article, "analysis", "breaking-category-assigned", {
          category,
          cluster: article.breaking.id,
        });
    }
    if (!category) {
      invalidCategory += 1;
      decision(article, "analysis", "invalid-category");
      continue;
    }

    if (
      article.strictFocus &&
      Array.isArray(article.focus) &&
      article.focus.length &&
      !article.focus.includes(category) &&
      isBreaking(article) &&
      clusterCoversCategory(article, category)
    ) {
      decision(article, "analysis", "breaking-cluster-category-kept", {
        category,
        cluster: article.breaking.id,
      });
    } else if (
      article.strictFocus &&
      Array.isArray(article.focus) &&
      article.focus.length &&
      !article.focus.includes(category)
    ) {
      const remapped = isBreaking(article)
        ? remapToFocus(article, categories)
        : null;
      if (!remapped) {
        strictMismatch += 1;
        decision(article, "analysis", "strict-focus-mismatch", { category });
        continue;
      }
      decision(article, "analysis", "breaking-focus-remapped", {
        from: category,
        category: remapped,
        cluster: article.breaking.id,
      });
      category = remapped;
    }

    const modelScore = score;
    const floor = breakingFloor(article);
    if (floor && score < floor) score = floor;

    const normalized = {
      ...article,
      category,
      score,
      ...(score !== modelScore ? { modelScoreBeforeBreaking: modelScore } : {}),
      topicKey: topicKey(
        withoutPromptExample(
          textField(row, [
            "topicKey",
            "topic_key",
            "assunto",
            "storyKey",
            "story_key",
          ]),
        ) || article.originalTitle,
      ),
      headline: limitCopy(
        textField(
          row,
          ["headline", "title", "titulo", "manchete"],
          article.originalTitle,
        ),
        220,
        config.language,
      ),
      summary: limitCopy(
        textField(
          row,
          ["summary", "resumo", "description", "descricao"],
          article.excerpt || "",
        ),
        900,
        config.language,
      ),
      tags: tagsField(row).filter((tag) => withoutPromptExample(tag)),
    };
    decision(
      normalized,
      "analysis",
      score < config.llmMinScore ? "below-score" : "approved",
      { category, score },
    );
    classified.push(normalized);

    if (score < config.llmMinScore) {
      belowScore += 1;
      continue;
    }
    approved.push(normalized);
  }

  return {
    approved,
    classified,
    matchedArticleIds: [...matchedArticleIds],
    stats: {
      rows: rows.length,
      matched: matchedArticleIds.size,
      missing: Math.max(0, batch.length - matchedArticleIds.size),
      invalidId,
      invalidCategory,
      strictMismatch,
      belowScore,
      mismatched,
      recovered: 0,
    },
  };
}

async function analyzeBatchOnce(batch, extraInstruction = "") {
  let system = extraInstruction
    ? `${analysisSystem}\n\n${extraInstruction}`
    : analysisSystem;
  const schema = itemsSchema({
    id: { type: "integer", minimum: 1, maximum: batch.length },
    category: {
      type: ["string", "null"],
      enum: [...categories.map((c) => c.slug), null],
    },
    score: { type: "number", minimum: 0, maximum: 10 },
    topicKey: { type: "string" },
    headline: { type: "string" },
    summary: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
  });
  const sameLanguage = (language) =>
    String(language || "und")
      .toLowerCase()
      .split(/[-_]/)[0] === config.language.toLowerCase().split("-")[0];
  if (
    config.copyMode === "extractive" &&
    batch.every((article) => sameLanguage(article.language))
  ) {
    delete schema.properties.items.items.properties.headline;
    delete schema.properties.items.items.properties.summary;
    schema.properties.items.items.required =
      schema.properties.items.items.required.filter(
        (field) => !["headline", "summary"].includes(field),
      );
    system +=
      "\nEXTRACTIVE MODE: Do not return headline or summary. Classify, score, identify the topic and tags only; source sentences will be composed deterministically.";
  }
  const parsed = await chatJson(
    system,
    payloadForBatch(batch),
    150000,
    schema,
    "analysis",
  );
  const result = parseBatch(parsed, batch);
  if (config.copyMode === "extractive") {
    for (const article of [...result.approved, ...result.classified])
      if (sameLanguage(article.language)) {
        article.headline = limitCopy(
          article.originalTitle,
          220,
          config.language,
        );
        article.summary = sourceSummary(article.excerpt, config.language);
      }
  }
  return result;
}

function betterResult(current, candidate) {
  if (candidate.stats.matched !== current.stats.matched)
    return candidate.stats.matched > current.stats.matched
      ? candidate
      : current;
  if (candidate.classified.length !== current.classified.length)
    return candidate.classified.length > current.classified.length
      ? candidate
      : current;
  return candidate.stats.invalidId < current.stats.invalidId
    ? candidate
    : current;
}

function mergeBatchResults(base, extra, batch) {
  const classified = new Map(
    base.classified.map((article) => [article.id, article]),
  );
  const approved = new Map(
    base.approved.map((article) => [article.id, article]),
  );
  for (const article of extra.classified) classified.set(article.id, article);
  for (const article of extra.approved) approved.set(article.id, article);

  const matched = new Set([
    ...base.matchedArticleIds,
    ...extra.matchedArticleIds,
  ]);
  return {
    approved: [...approved.values()],
    classified: [...classified.values()],
    matchedArticleIds: [...matched],
    stats: {
      rows: base.stats.rows + extra.stats.rows,
      matched: matched.size,
      missing: Math.max(0, batch.length - matched.size),
      invalidId: base.stats.invalidId + extra.stats.invalidId,
      invalidCategory: base.stats.invalidCategory + extra.stats.invalidCategory,
      strictMismatch: base.stats.strictMismatch + extra.stats.strictMismatch,
      mismatched:
        Number(base.stats.mismatched || 0) +
        Number(extra.stats.mismatched || 0),
      belowScore: [...classified.values()].filter(
        (article) => Number(article.score) < config.llmMinScore,
      ).length,
      recovered:
        Number(base.stats.recovered || 0) + Number(extra.stats.matched || 0),
    },
  };
}

async function analyzeBatch(batch) {
  let result = await analyzeBatchOnce(batch);
  let retried = false;
  let microRetried = false;

  if (result.stats.missing > 0 || result.stats.invalidId > 0) {
    count("analysisRetries");
    retried = true;
    const retry = await analyzeBatchOnce(
      batch,
      `ATENÇÃO AO SCHEMA: este lote possui exatamente ${batch.length} matérias e os únicos ids válidos são ${batch.map((_, index) => index + 1).join(", ")}. Devolva cada um exatamente uma vez.`,
    );
    result = betterResult(result, retry);
  }

  if (result.stats.missing > 0) {
    const matched = new Set(result.matchedArticleIds);
    const missingArticles = batch.filter((article) => !matched.has(article.id));
    for (let offset = 0; offset < missingArticles.length; offset += 3) {
      count("analysisMicroRetries");
      microRetried = true;
      const chunk = missingArticles.slice(offset, offset + 3);
      try {
        const recovered = await analyzeBatchOnce(
          chunk,
          `RECUPERAÇÃO: responda TODOS os ${chunk.length} itens. Os ids válidos são somente ${chunk.map((_, index) => index + 1).join(", ")}.`,
        );
        result = mergeBatchResults(result, recovered, batch);
      } catch {}
    }
  }

  // A multi-publisher story whose answer never matched its own text is not
  // dropped: it takes the source desk and the breaking score floor, with the
  // original title, exactly as when the model answers category null.
  const answered = new Set(result.matchedArticleIds);
  const unanswered = batch.filter(
    (article) => !answered.has(article.id) && isBreaking(article),
  );
  if (unanswered.length) {
    const fallback = parseBatch(
      {
        items: unanswered.map((_, index) => ({
          id: index + 1,
          category: null,
          score: 0,
        })),
      },
      unanswered,
    );
    for (const article of fallback.classified)
      decision(article, "analysis", "breaking-answer-unavailable", {
        cluster: article.breaking.id,
      });
    result = mergeBatchResults(result, fallback, batch);
  }

  return { ...result, retried, microRetried };
}

function addUnique(target, article, ids) {
  if (!article || ids.has(article.id)) return false;
  target.push(article);
  ids.add(article.id);
  return true;
}

async function analyzeArticlesUncached(articles, onProgress = () => {}) {
  // Batch by source desk: a small model mixes up ids and categories when one
  // batch interleaves sports, tech and economy. The sort is stable, so recency
  // order inside each desk is preserved.
  const deskOf = (article) =>
    article.focus?.length
      ? editorialFamily({ category: article.focus[0] })
      : "";
  const selected = articles
    .slice(0, config.maxCandidates)
    .sort((a, b) => deskOf(a).localeCompare(deskOf(b)));
  const analyzed = [];
  const classified = [];
  const analyzedIds = new Set();
  const classifiedIds = new Set();
  const totalBatches = Math.ceil(selected.length / config.aiBatchSize);
  let failedBatches = 0;

  for (
    let offset = 0, batchNumber = 1;
    offset < selected.length;
    offset += config.aiBatchSize, batchNumber += 1
  ) {
    const batch = selected.slice(offset, offset + config.aiBatchSize);
    onProgress({
      status: "start",
      batch: batchNumber,
      totalBatches,
      total: selected.length,
    });
    try {
      const result = await analyzeBatch(batch);
      for (const article of result.approved)
        addUnique(analyzed, article, analyzedIds);
      for (const article of result.classified)
        addUnique(classified, article, classifiedIds);
      onProgress({
        status: "done",
        batch: batchNumber,
        totalBatches,
        approved: result.approved.length,
        classified: result.classified.length,
        ...result.stats,
        retried: result.retried || result.microRetried,
      });
    } catch (error) {
      failedBatches += 1;
      onProgress({
        status: "error",
        batch: batchNumber,
        totalBatches,
        error: error.message || String(error),
      });
    }
  }

  const rescueFloor = Math.max(0, config.llmMinScore - 1);
  if (!analyzed.length && classified.length) {
    const rescue = classified
      .filter((article) => article.score >= rescueFloor && article.score > 0)
      .sort(
        (a, b) =>
          Number(b.score) - Number(a.score) ||
          new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0),
      )
      .slice(0, Math.min(30, classified.length));
    for (const article of rescue) addUnique(analyzed, article, analyzedIds);
    if (rescue.length)
      onProgress({
        status: "rescue",
        count: rescue.length,
        threshold: config.llmMinScore,
      });
  }

  const targetPerCategory = config.itemsPerCategory + 1;

  for (const category of categories) {
    let count = analyzed.filter(
      (article) => article.category === category.slug,
    ).length;
    if (count < targetPerCategory) {
      const extras = classified
        .filter(
          (article) =>
            article.category === category.slug &&
            !analyzedIds.has(article.id) &&
            Number(article.score) >= rescueFloor,
        )
        .sort(
          (a, b) =>
            Number(b.score) - Number(a.score) ||
            new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0),
        );

      let added = 0;
      for (const article of extras) {
        if (count >= targetPerCategory) break;
        if (addUnique(analyzed, article, analyzedIds)) {
          count += 1;
          added += 1;
        }
      }
      if (added)
        onProgress({
          status: "category-rescue",
          category: category.name,
          count: added,
          floor: rescueFloor,
          total: count,
        });
    }
  }

  if (!analyzed.length && failedBatches === totalBatches) {
    throw new Error(
      "Todos os lotes falharam ao conversar com o Ollama. Veja as mensagens de erro acima.",
    );
  }

  return analyzed.sort((a, b) => {
    const priorityA = profile.priorityCategories.includes(a.category)
      ? 0.25
      : 0;
    const priorityB = profile.priorityCategories.includes(b.category)
      ? 0.25
      : 0;
    const score = Number(b.score) + priorityB - (Number(a.score) + priorityA);
    return score || new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0);
  });
}

function editorPool(articles, limit = 96) {
  const selected = [];
  const ids = new Set();
  const perCategory = Math.max(2, config.itemsPerCategory + 1);

  for (const category of categories) {
    const candidates = articles
      .filter((article) => article.category === category.slug)
      .sort(
        (a, b) =>
          Number(b.sectionScore ?? b.score ?? 0) -
            Number(a.sectionScore ?? a.score ?? 0) ||
          Number(b.frontPageScore ?? 0) - Number(a.frontPageScore ?? 0) ||
          new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0),
      )
      .slice(0, perCategory);
    for (const article of candidates) addUnique(selected, article, ids);
  }

  const overall = [...articles].sort(
    (a, b) =>
      Number(b.frontPageScore ?? b.score ?? 0) -
        Number(a.frontPageScore ?? a.score ?? 0) ||
      Number(b.sectionScore ?? b.score ?? 0) -
        Number(a.sectionScore ?? a.score ?? 0) ||
      new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0),
  );
  for (const article of overall) {
    if (selected.length >= limit) break;
    addUnique(selected, article, ids);
  }
  return selected.slice(0, limit);
}

export async function curateNewsletter(articles, editionDate) {
  const compact = editorPool(articles).map((article) => ({
    id: article.id,
    category: article.category,
    score: article.score,
    sectionScore: article.sectionScore,
    frontPageScore: article.frontPageScore,
    source: article.source,
    publishedAt: article.publishedAt,
    topicKey: article.topicKey,
    headline: article.headline,
    summary: article.summary,
    tags: article.tags,
  }));

  const emptySections = Object.fromEntries(
    categories.map((category) => [category.slug, []]),
  );
  const sectionTitles = Object.fromEntries(
    categories.map((category) => [category.slug, category.name]),
  );
  const responseExample = {
    title: "string",
    intro: "string",
    leadId: 123,
    sectionTitles,
    sections: emptySections,
  };

  const system = `Você é o editor-chefe do ${publication.name}.
Monte uma newsletter curta, calma e realmente útil usando SOMENTE os IDs fornecidos.
${localeBrief}
REGRAS:
- escolha 1 manchete principal entre as matérias mais importantes, dando preferência ao maior frontPageScore quando disponível;
- escolha no máximo ${config.itemsPerCategory} matérias por categoria;
- sempre que existirem candidatas suficientes, preencha ${config.itemsPerCategory} matérias em cada categoria;
- existem ${categories.length} seções configuradas e TODAS devem aparecer como chaves em sections;
- uma seção só fica incompleta quando realmente não houver candidatas válidas;
- não use a manchete novamente nas seções;
- não repita a mesma história, acontecimento ou topicKey;
- prefira impacto, utilidade, novidade e relevância a clickbait;
- equilibre fontes quando houver alternativas equivalentes;
- escreva title, intro, sectionTitles em ${config.language}, naturais para ${config.editorialContext};
- não invente informações.

Categorias configuradas:
${taxonomy}

Retorne SOMENTE JSON válido no formato:
${JSON.stringify(responseExample)}`;

  const schema = {
    type: "object",
    properties: {
      title: { type: "string" },
      intro: { type: "string" },
      leadId: { type: "integer", enum: compact.map((article) => article.id) },
      sectionTitles: {
        type: "object",
        properties: Object.fromEntries(
          categories.map((category) => [category.slug, { type: "string" }]),
        ),
        required: categories.map((category) => category.slug),
        additionalProperties: false,
      },
      sections: {
        type: "object",
        properties: Object.fromEntries(
          categories.map((category) => [
            category.slug,
            {
              type: "array",
              items: {
                type: "integer",
                enum: compact.map((article) => article.id),
              },
            },
          ]),
        ),
        required: categories.map((category) => category.slug),
        additionalProperties: false,
      },
    },
    required: ["title", "intro", "leadId", "sectionTitles", "sections"],
    additionalProperties: false,
  };
  return chatJson(
    system,
    `Data da edição: ${editionDate}\nIdioma: ${config.language}\nContexto editorial: ${config.editorialContext}\nPerfil editorial: ${profile.name}\n\nCandidatas:\n${JSON.stringify(compact)}`,
    150000,
    schema,
  );
}

const analysisCache = new DiskCache(config.cacheDir);
async function finalizeCopy(articles) {
  const results = [];
  for (const article of articles) {
    const backed = enforceCopyProvenance(article, config.language);
    const result = await recoverLocalizedCopy(backed);
    if (!result) {
      decision(backed, "copy", "localization-failed", {
        language: config.language,
        sourceLanguage: article.language,
      });
      console.warn(
        `  Tradução rejeitada (${config.language}): ${article.originalTitle || article.headline}. A candidata não será publicada no idioma original.`,
      );
      continue;
    }
    decision(result, "copy", result.provenance.action, {
      status: result.provenance.status,
      issues:
        result.provenance.originalIssues ||
        result.provenance.unsupportedNumbers,
    });
    results.push(result);
  }
  return results;
}
export async function analyzeArticles(articles, onProgress = () => {}) {
  if (!config.analysisCacheDays)
    return finalizeCopy(await analyzeArticlesUncached(articles, onProgress));
  const keys = new Map();
  const hits = [];
  const pending = [];
  for (const article of articles) {
    const key = digest({
      version: 9,
      breaking: article.breaking
        ? [article.breaking.level, article.breaking.publishers]
        : null,
      model: config.ollamaModel,
      modelDigest: config.ollamaModelDigest || null,
      copyMode: config.copyMode,
      prompt: analysisSystem,
      language: config.language,
      context: config.editorialContext,
      region: config.region,
      taxonomy: categories,
      stableId: article.stableId,
      content: [article.originalTitle, article.excerpt, article.publishedAt],
      focus: article.focus,
      strict: article.strictFocus,
      guardrail: article.editorialGuardrail,
      threshold: config.llmMinScore,
    });
    keys.set(article.id, key);
    const cached = await analysisCache.get("analysis", key);
    if (cached) {
      hits.push({
        ...article,
        ...cached,
        id: article.id,
        stableId: article.stableId,
      });
      count("analysisCacheHits");
    } else pending.push(article);
  }
  const analyzed = pending.length
    ? await analyzeArticlesUncached(pending, onProgress)
    : [];
  for (const article of analyzed) {
    const cached = Object.fromEntries(
      ["category", "score", "topicKey", "headline", "summary", "tags"].map(
        (key) => [key, article[key]],
      ),
    );
    await analysisCache.set(
      "analysis",
      keys.get(article.id),
      cached,
      config.analysisCacheDays * 86400000,
    );
  }
  return finalizeCopy([...hits, ...analyzed].sort((a, b) => a.id - b.id));
}

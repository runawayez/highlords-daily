// Small local models answer batches by id and sometimes attach the answer of
// one story to the id of another (2026-12-09: the review of a car-price story
// talked about a Netflix premiere; a Cosan/Rumo deal got a tax-reform headline).
// These helpers check that a model answer talks about the story it is attached
// to, using only words shared with the source title and excerpt.

// Words that say nothing about which story an answer refers to: function
// words, editorial meta-vocabulary and terms common to any Brazilian edition.
const GENERIC = new Set(
  `
  para pela pelo pelas pelos como mais menos sobre entre apos antes desde ainda
  esta este estas estes essa esse essas esses isso isto aquele aquela muito
  muita muitos muitas outro outra outros outras qual quais quando onde porque
  pois tambem apenas sendo seria serao foram sera seus suas dele dela deles
  todo toda todos todas cada mesmo mesma nova novo novas novos hoje ontem
  agora fazer feito pode podem deve devem tem temos teve havia ser sao estao
  texto materia materias noticia noticias conteudo categoria categorias tema
  temas foco focado relacionado relacionada descreve descrevendo menciona
  mencionando fala falando trata tratando aborda abordando destaca destacando
  principal central assunto artigo reportagem detalhes informacoes
  melhor enquadra classificacao classificado contexto tecnologia tecnologico
  relacao relacionado relacionados
  brasil brasileiro brasileira brasileiros brasileiras governo pais anos
  about with from that this these those there their have will would which
  what when where into over after before more most also only story article
  text news content category topic focus related describes mentions
  `
    .split(/\s+/)
    .filter(Boolean),
);

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function stem(token) {
  // Light plural folding: "salarios" ~ "salario", "camaras" ~ "camara".
  return token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token;
}

export function distinctiveTokens(value) {
  const tokens = new Set();
  for (const raw of normalize(value).match(/[\p{L}\p{N}]+/gu) || []) {
    const numeric = /^\p{N}+$/u.test(raw);
    if (numeric ? raw.length < 2 : raw.length < 4) continue;
    if (GENERIC.has(raw)) continue;
    tokens.add(stem(raw));
  }
  return tokens;
}

function sourceTokens(article = {}) {
  return distinctiveTokens(
    `${article.originalTitle || article.title || ""} ${article.excerpt || ""}`,
  );
}

export function sharedTokens(answerText, article = {}) {
  const source = sourceTokens(article);
  return [...distinctiveTokens(answerText)].filter((token) =>
    source.has(token),
  );
}

const LATIN = /^[\p{Script=Latin}\p{N}]+$/u;
const latinOnly = (tokens) => [...tokens].filter((token) => LATIN.test(token));

function baseLanguage(value) {
  return String(value || "und")
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
}

// Mismatch needs evidence: the answer must say something distinctive and the
// source must be comparable with it. An answer with no distinctive word ("A",
// "tag") or written in another script than the source proves nothing either
// way and is accepted. Otherwise it must share `required` words with the
// source (or all its distinctive words, when it has fewer).
function judge(
  answerText,
  article,
  required,
  comparableScripts,
  ignore = new Set(),
) {
  const answer = new Set(
    [...distinctiveTokens(answerText)].filter((token) => !ignore.has(token)),
  );
  const source = sourceTokens(article);
  let answerSet = answer;
  let sourceSet = source;
  if (!comparableScripts) {
    answerSet = new Set(latinOnly(answer));
    sourceSet = new Set(latinOnly(source));
  }
  if (!answerSet.size || !sourceSet.size) return { aligned: true, shared: [] };
  const shared = [...answerSet].filter((token) => sourceSet.has(token));
  return {
    aligned: shared.length >= Math.min(required, answerSet.size),
    shared,
  };
}

// Dropping an analysis answer costs a retry or the story, so the analysis
// check is conservative: it rejects only an answer with two or more
// distinctive non-numeric words and none of them in the source (a tax-reform headline on
// a Cosan/Rumo story, "Nicolas Cage" tags on another trailer). A paraphrased
// topicKey that keeps one source word passes. Cross-language copy is compared
// on Latin-script names and numbers only. "und" sources are treated as
// same-language: in practice they are local feeds without a language tag
// (Exame on 2026-12-09).
export function copyMatchesArticle(article, copyText, outputLanguage) {
  const source = baseLanguage(article?.language);
  const crossLanguage =
    source !== "und" && source !== baseLanguage(outputLanguage);
  const result = judge(copyText, article, 1, !crossLanguage);
  // Numbers confirm a match when shared ("200 MP", "2006") but are no proof of
  // a mismatch: an id-like "fixture-10" or "top-10" says nothing.
  const answerSize = [...distinctiveTokens(copyText)].filter(
    (token) => !/^\p{N}+$/u.test(token),
  ).length;
  return answerSize < 2 ? { aligned: true, shared: result.shared } : result;
}

// Ignoring a review costs nothing (the analysis category stands), so the bar
// is higher: two distinctive shared words. One shared word is enough only when
// no other story in the batch shares more: crossed reasons on 2026-12-09 kept
// one stray word ("publica", "equipe") with their story but matched another
// story strongly, while "IA fortalecendo hackers, não tem relação com saúde"
// (2026-12-10) shares only "hackers" with its own story and nothing elsewhere.
// Category names ("não tem relação com saúde") describe the taxonomy, not the
// story, and are ignored: pass them as `taxonomyWords`.
export function reasonMatchesArticle(
  article,
  reason,
  others = [],
  taxonomyWords = new Set(),
) {
  const result = judge(reason, article, 2, false, taxonomyWords);
  if (result.aligned || result.shared.length < 1) return result;
  const own = result.shared.length;
  const elsewhere = others
    .filter((other) => other && other !== article)
    .some(
      (other) =>
        judge(reason, other, 2, false, taxonomyWords).shared.length > own,
    );
  return { ...result, aligned: !elsewhere };
}

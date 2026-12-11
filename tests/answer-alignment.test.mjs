// Regressões de 2026-12-09: o qwen3:4b pulou uma matéria do lote e deslocou as
// respostas seguintes. Títulos, trechos e respostas são os reais do dia
// (respostas capturadas com o modelo real). Estes testes não chamam o Ollama:
// provam que o código detecta o cruzamento, não medem a acurácia do modelo.
import test from "node:test";
import assert from "node:assert/strict";
import {
  copyMatchesArticle,
  distinctiveTokens,
  reasonMatchesArticle,
} from "../src/editorial/answer-alignment.mjs";
import { isSportsCategory } from "../src/editorial/sports-evidence.mjs";
import { editorialFamily } from "../src/editorial/balance.mjs";
import { parseBatch, resolveRowIds } from "../src/services/ollama.mjs";
import {
  applySemanticReview,
  resolveReviewRows,
} from "../plugins/10-semantic-editorial-review.plugin.mjs";
import { articleSimilarity } from "../src/services/memory.mjs";
import { categories, config } from "../src/config.mjs";

const story = (id, originalTitle, excerpt = "", overrides = {}) => ({
  id,
  language: "pt-BR",
  originalTitle,
  excerpt,
  link: `https://example.com/${id}`,
  ...overrides,
});

const cosanExame = story(
  101,
  "Cosan vende 10% da Rumo à gigante chinesa do agro por R$ 3,42 bilhões",
  "A Cosan fechou um acordo para vender 10% do capital da Rumo, uma das principais empresas de logística ferroviária do Brasil, à chinesa Cofco International por aproximadamente R$ 3,42 bilhões.",
  { language: "und", source: "Exame" },
);

test("um título gerado sobre outro assunto não passa como cópia da matéria", () => {
  const invented = copyMatchesArticle(
    cosanExame,
    "Brasil: O desafio da reforma tributária para o crescimento econômico. A reforma tributária proposta pelo governo do PT é vista como um desafio crucial.",
    "pt-BR",
  );
  assert.equal(invented.aligned, false);

  const faithful = copyMatchesArticle(
    cosanExame,
    "Cosan vende fatia da Rumo à Cofco por R$ 3,42 bilhões",
    "pt-BR",
  );
  assert.equal(faithful.aligned, true);
});

test("respostas deslocadas voltam para a matéria que descrevem", () => {
  // Lote real de filmes: o modelo pulou o item 1 e respondeu 2..4 como 1..3.
  const batch = [
    story(
      1,
      "TERROR com astro de ‘Alien: Romulus’ sobre a Guerra do Vietnã ganha trailer",
    ),
    story(
      2,
      "Nicolas Cage enfrenta Bill Skarsgård no novo trailer EXPLOSIVO de ‘O Senhor das Armas 2’",
    ),
    story(
      3,
      "Tim Allen e Kat Dennings estão de volta no novo trailer HILÁRIO de ‘Shifting Gears’",
    ),
    story(
      4,
      "Jessica Biel é destaque no novo teaser de documentário sobre Justin Timberlake para a Apple TV",
    ),
  ];
  const rows = [
    {
      id: 1,
      topicKey: "O Senhor das Armas 2",
      tags: ["trailer", "Nicolas Cage", "Bill Skarsgård"],
    },
    {
      id: 2,
      topicKey: "Shifting Gears",
      tags: ["trailer", "Tim Allen", "Kat Dennings"],
    },
    {
      id: 3,
      topicKey: "Timberlake",
      tags: ["documentário", "Apple TV", "Jessica Biel", "Justin Timberlake"],
    },
  ];
  const resolved = resolveRowIds(rows, batch, "pt-BR");
  assert.deepEqual(
    resolved.map((entry) => entry.resolvedId),
    [2, 3, 4],
  );
});

test("uma resposta genérica repetida não é atribuída a nenhuma matéria", () => {
  const batch = [
    cosanExame,
    story(
      102,
      "Google lança prêmio para reconhecer uso de IA por marcas brasileiras",
    ),
  ];
  const generic = {
    topicKey: "politica",
    tags: ["reforma tributária", "governo do PT", "política fiscal"],
  };
  const resolved = resolveRowIds(
    [
      { id: 1, ...generic },
      { id: 2, ...generic },
    ],
    batch,
    "pt-BR",
  );
  assert.deepEqual(
    resolved.map((entry) => entry.resolvedId),
    [null, null],
  );
});

test("o Unity não herda a categoria da matéria vizinha do lote", () => {
  const [unityCategory, otherCategory] = categories.map((item) => item.slug);
  const batch = [
    story(
      1,
      "Build de jogo Unity para iOS sem Mac: testei o caminho inteiro a partir do Windows",
      "Seu jogo já roda no Android, falta só a versão de iOS e você está no Windows. O build para iOS acontece em duas etapas, e a segunda precisa do Xcode.",
    ),
    story(
      2,
      "Militar condenado pelo massacre de Fort Hood é executado nos EUA",
      "Nidal Hasan foi executado pelo Exército americano.",
    ),
  ];
  const parsed = parseBatch(
    {
      items: [
        {
          id: 1,
          category: otherCategory,
          score: 8,
          topicKey: "us-military-execution",
          tags: ["nidal-hasan", "fort-hood", "execution"],
        },
        {
          id: 2,
          category: unityCategory,
          score: 8,
          topicKey: "unity-ios-build",
          tags: ["unity", "ios", "xcode", "windows"],
        },
      ],
    },
    batch,
  );
  const byTitle = Object.fromEntries(
    parsed.classified.map((item) => [item.originalTitle.slice(0, 5), item]),
  );
  assert.equal(byTitle["Build"].category, unityCategory);
  assert.equal(byTitle["Milit"].category, otherCategory);
  assert.equal(parsed.stats.mismatched, 0);
});

test("o placeholder do exemplo do prompt não vira topicKey nem tag", () => {
  const batch = [
    story(1, "Cosan vende 10% da Rumo à COFCO por R$ 3,4 bilhões", "", {
      language: "en",
    }),
  ];
  const parsed = parseBatch(
    {
      items: [
        {
          id: 1,
          category: categories[0].slug,
          score: 8,
          topicKey: "assunto-central",
          tags: ["tag", "Cosan"],
          headline: "Cosan sells 10% of Rumo",
        },
      ],
    },
    batch,
  );
  const [result] = parsed.classified;
  assert.notEqual(result.topicKey, "assunto-central");
  assert.deepEqual(result.tags, ["Cosan"]);
});

test("revisão semântica com justificativa de outra matéria se abstém", () => {
  const [current, wrong] = categories.map((item) => item.slug);
  const carro = story(
    7,
    "Quantos salários mínimos custava o carro mais vendido de 2006 e o similar hoje?",
    "O CT Auto vai comparar o Volkswagen Gol 2006, carro mais vendido do país à época, com seu equivalente após duas décadas, o Polo Track.",
    { category: current },
  );
  const rows = resolveReviewRows(
    [carro],
    [
      {
        id: 7,
        action: "reclassify",
        category: wrong,
        confidence: 0.8,
        reason:
          "O texto menciona a Netflix lançando uma nova rom-com chamada 'NATALINA' sobre looping temporal.",
      },
    ],
  );
  assert.equal(rows[0].action, "unverified");
  const { articles } = applySemanticReview([carro], rows);
  assert.equal(articles.length, 1);
  assert.equal(articles[0].category, current);

  assert.equal(
    reasonMatchesArticle(
      carro,
      "Compara o preço do Gol 2006 com o Polo Track em salários mínimos.",
    ).aligned,
    true,
  );
});

test("revisão cruzada que mandaria rejeitar não derruba a matéria", () => {
  const govbr = story(
    8,
    "Serviço digital do governo mais utilizado, assinatura gov.br bate recorde e chega a 300 milhões de documentos assinados em 2026",
    "A ferramenta de assinatura digital do gov.br alcançou a marca de 300 milhões de documentos assinados em 2026.",
    { category: categories[0].slug },
  );
  const rows = resolveReviewRows(
    [govbr],
    [
      {
        id: 8,
        action: "reject",
        category: null,
        confidence: 0.95,
        reason:
          "O texto fala sobre o carro mais vendido de 2006 e o similar atualmente, com foco no custo em salários mínimos.",
      },
    ],
  );
  const { articles } = applySemanticReview([govbr], rows);
  assert.equal(articles.length, 1);
});

test("título reescrito não esconde a mesma notícia no dedupe", () => {
  const brazilJournal = story(
    201,
    "Cosan vende 10% da Rumo à COFCO por R$ 3,4 bilhões",
    "",
    { source: "Brazil Journal" },
  );
  brazilJournal.headline = brazilJournal.originalTitle;
  const exame = {
    ...cosanExame,
    headline:
      "Brasil: O desafio da reforma tributária para o crescimento econômico",
    topicKey: "politica",
  };
  assert.ok(
    articleSimilarity(brazilJournal, exame) >= config.duplicateThreshold,
  );
});

test("topicKey parafraseado ou sem evidência não derruba a resposta da análise", () => {
  const falha = story(
    1,
    "Falha em sistema operacional expõe dados de usuários",
    "Pesquisadores encontraram uma falha que expõe dados pessoais.",
  );
  for (const topicKey of ["vazamento-de-dados", "fixture-1", "fixture-10"])
    assert.equal(
      copyMatchesArticle(falha, topicKey.replace(/-/g, " "), "pt-BR").aligned,
      true,
      topicKey,
    );
  const [entry] = resolveRowIds(
    [{ id: 1, category: categories[0].slug, topicKey: "vazamento-de-dados" }],
    [falha],
    "pt-BR",
  );
  assert.equal(entry.resolvedId, 1);
});

// Regressões de 2026-12-10.
test("grande notícia de fonte estrita mantém a categoria que o grupo cobre", () => {
  const sports = categories.find((item) => isSportsCategory(item.slug)).slug;
  const tech = categories.find(
    (item) =>
      !isSportsCategory(item.slug) && editorialFamily(item) !== "sports",
  ).slug;
  const preview = story(
    1,
    "São Paulo x Palmeiras: onde assistir, horário e escalações da semifinal do Paulistão Feminino",
    "Nesta quinta-feira (10), São Paulo e Palmeiras se enfrentam no jogo de ida da semifinal do Campeonato Paulista Feminino. A bola rola às 19h no Brinco de Ouro da Princesa.",
    {
      source: "Olhar Digital",
      focus: [tech],
      strictFocus: true,
      breaking: {
        id: "breaking-2",
        level: "notable",
        publishers: 4,
        families: ["sports", "technology"],
      },
    },
  );
  const parsed = parseBatch(
    {
      items: [
        {
          id: 1,
          category: sports,
          score: 7.5,
          topicKey: "sao-paulo-palmeiras-semifinal",
        },
      ],
    },
    [preview],
  );
  assert.equal(parsed.classified[0].category, sports);

  // Grupo sem a família da categoria: continua indo para a editoria da fonte.
  const outside = {
    ...preview,
    breaking: { ...preview.breaking, families: ["technology"] },
  };
  const remapped = parseBatch(
    {
      items: [
        {
          id: 1,
          category: sports,
          score: 7.5,
          topicKey: "sao-paulo-palmeiras-semifinal",
        },
      ],
    },
    [outside],
  );
  assert.equal(remapped.classified[0].category, tech);
});

test("justificativa com uma palavra da matéria vale se não combina melhor com outra", () => {
  const hackers = story(
    1,
    "IA fortalece hackers, mas só 1 em cada 10 empresas a usa na defesa",
    "A inteligência artificial está ampliando a capacidade dos hackers, mas as empresas ainda recorrem pouco aos modelos mais avançados para se defender.",
  );
  const covid = story(
    2,
    "Casos de covid ainda estão em alta no estado do Rio",
    "O Panorama Covid mostra aumento na circulação da doença. De acordo com a Secretaria de Saúde do estado, esse foi o maior número verificado este ano.",
  );
  const saudeWords = distinctiveTokens("saude Saúde");
  assert.equal(
    reasonMatchesArticle(
      hackers,
      "O texto fala sobre IA fortalecendo hackers, mas não tem relação com saúde.",
      [hackers, covid],
      saudeWords,
    ).aligned,
    true,
  );

  // 2026-12-09: uma palavra solta ("publica") com a própria matéria, mas a
  // justificativa descreve outra matéria do lote.
  const emendas = story(
    3,
    "Na mira do ajuste fiscal, emendas já somam R$ 40,2 bilhões",
    "As emendas parlamentares pagas pela administração pública já somam R$ 40,2 bilhões.",
  );
  const china = story(
    4,
    "China executa ex-funcionário público condenado por corrupção",
    "A China executou um ex-funcionário público condenado por corrupção.",
  );
  assert.equal(
    reasonMatchesArticle(
      emendas,
      "O texto aborda a execução de um ex-funcionário público condenado por corrupção na China.",
      [emendas, china],
    ).aligned,
    false,
  );
});

# Grandes notícias — 5.7.0

## O problema

Em 13/11/2026 o maior assunto do dia foi o apagão global da Microsoft (Outlook, Teams e Copilot). Sete veículos de três editorias o cobriram e **nenhuma** das dez matérias entrou na edição:

- seis foram descartadas por `strict-focus-mismatch`: o modelo escolheu uma categoria fora do `focus` da fonte e a matéria saiu na hora;
- quatro receberam nota menor que o corte (`below-score`), porque o modelo local avalia cada matéria isoladamente e "falha em serviço" não grita no título.

Antes da 5.7 o sistema só usava "muitos veículos cobrem o mesmo fato" depois da análise, com peso de 4 a 6% no ranking. Um modelo pequeno nunca compensava isso.

## O que mudou

### Detecção de grande notícia (`src/editorial/breaking.mjs`)

Roda na coleta, antes do limite de candidatas e da análise, sem chamar o modelo.

1. Agrupa matérias das últimas 36 h que compartilham pelo menos 2 termos distintivos do título (termos muito comuns no lote são ignorados). Só liga matérias de veículos diferentes.
2. Poda o agrupamento aos termos centrais (presentes em ao menos 35% do grupo). Isso impede que palavras genéricas como "sexta-feira" ou "ataque hacker" juntem assuntos sem relação.
3. Classifica o grupo:
   - **major**: 6 ou mais veículos e 2 ou mais editorias (ou 9 veículos);
   - **notable**: 4 ou mais veículos e 2 ou mais editorias (ou 7 veículos numa só editoria).
   Uma partida de futebol coberta só por veículos esportivos não vira grande notícia.
4. Marca `article.breaking` e registra a decisão `breaking-cluster` no relatório. No máximo 4 grupos por edição, um representante por veículo.

Medido sobre as 183 matérias reais de 13/11: um único grupo (Microsoft/Outlook, 7 veículos, 15 matérias) e nenhum falso positivo.

### Efeitos no pipeline

| Etapa | Efeito |
|---|---|
| Coleta (`rss.mjs`) | Representantes entram primeiro no limite de candidatas. |
| Análise (`ollama.mjs`) | O modelo recebe `coveredByPublishers`. Categoria fora do `focus` é **remapeada** para a editoria da fonte, não descartada. Nota mínima 7,5 (major) ou 6 (notable); a nota original fica em `modelScoreBeforeBreaking`. |
| Revisão semântica | Pode reclassificar, mas não rejeitar uma grande notícia. |
| Ranking | Depois da calibração global: seção +1,5 / +0,8 e capa +2,5 / +1,2 (major / notable). |
| Balanço (`balance.mjs`) | Grandes notícias entram primeiro, ignoram tetos de família, categoria e fonte, e ocupam no máximo 1 vaga (2 se major). Não saem pelo teto de 25% de tecnologia. |

### Classificação em lotes por editoria

A análise agrupa os lotes pela editoria da fonte. Com lotes que misturavam esportes, tecnologia e economia, o qwen3:4b classificou, por exemplo, "Siri AI chegará a Apple TVs" como `esportes`, e 133 de 160 candidatas caíram em `strict-focus-mismatch` em 13/11. O agrupamento é uma mitigação; a eficácia no modelo real **não foi medida**: precisa de uma execução com Ollama.

### Fonte nova

`Canaltech Segurança` (RSS verificado em 13/11/2026, 50 itens), com `publisher_group: Canaltech` para não contar como segundo veículo.

## Diagnóstico

```bash
npm run editorial:why -- outlook          # o que aconteceu com cada matéria que cita "outlook"
npm run editorial:why -- --summary        # funil da edição: coleta, análise, ranking, seleção
```

O relatório HTML/JSON de cada edição ganha as decisões `breaking-cluster`, `breaking-focus-remapped` e `breaking-category-assigned`.

## Limites

- Cobertura de muitos veículos mede atenção da imprensa, não verdade nem importância jornalística. Um boato muito replicado vira grande notícia.
- A similaridade é lexical (português e inglês). Títulos que descrevem o mesmo fato com palavras diferentes podem não se agrupar.
- Cache de análise versionado (v7); histórico, feeds e imagens não são apagados.
- A qualidade do modelo local continua limitando a edição. Esta versão não troca o modelo.
- Nove testes antigos falham nesta máquina por usarem a taxonomia local em vez do preset BR (`unknown-section:ia-desenvolvimento`); falhavam antes da 5.7.

## Correções 5.7.1 (13/11/2026)

A primeira edição gerada com a 5.7.0 mostrou quatro problemas, três deles medidos no relatório:

1. **Escala de nota errada do modelo.** 84 das 150 notas da análise estavam entre 0 e 1 (nenhuma exatamente 0), enquanto o resto ficava em 6–8. "Senado aprova ajuste fiscal" (0,99) e o apagão da Microsoft (0,87) caíram em `below-score`. A leitura mais provável é que o qwen3:4b respondeu alguns lotes com "confiança" 0–1; a resposta bruta não é guardada, então isso é inferência. Agora um lote em que **todas** as notas positivas são ≤ 1 (e ao menos duas existem) é multiplicado por 10 e registrado como `score-rescaled`; o prompt exige a escala 0–10. Notas isoladas baixas e lotes mistos não são alterados.
2. **"Esportes" como lixeira.** O modelo rotulava como esportes uma matéria de preço de iPhone, uma promoção de supermercado e itens de economia. `src/editorial/sports-evidence.mjs` exige vocabulário esportivo no título ou texto da fonte para aceitar `esportes`/`futebol`, na análise (volta para a editoria da fonte) e na revisão semântica (mantém a categoria anterior). É um filtro lexical: bloqueia rótulos sem nenhuma evidência, não entende o assunto.
3. **Falsos positivos do detector.** Promoções (Black Friday, oferta, cupom, desconto) não formam mais grupo, e o grupo precisa ter dois termos centrais que aparecem juntos em 3 ou mais matérias de 3 ou mais veículos. Isso barra "Black Friday" e o grupo "Fazenda" (ministério + reality + "abre o jogo"). Reaplicado nas candidatas de 13/11: Microsoft/Outlook (major, 9 veículos) e Manchester United/Pochettino (notable, 8 veículos).
4. **Diagnóstico.** `editorial-report.json` ganha `breaking.clusters` e `breaking.pool` (tudo o que o detector viu), para investigar um evento não detectado com dados em vez de suposição.

Não confirmado: por que o Microsoft não foi agrupado na execução real com o conjunto completo da coleta. O replay com as candidatas o detecta; `breaking.pool` permitirá fechar essa lacuna na próxima edição. Também não foi medido o efeito dessas correções com o Ollama real.

## Correções 5.7.2 (09/12/2026)

A edição de 09/12 publicou um tutorial de Unity em Mundo, uma comparação de preço de carro em Ciência e a venda da Rumo pela Cosan com o título "Brasil: O desafio da reforma tributária", além de repetir a mesma notícia na manchete e em Economia.

1. **Respostas cruzadas na análise.** Reproduzido com o qwen3:4b real: num lote de 10 matérias de filmes o modelo pulou o item 1 e respondeu os itens 2–9 com os ids 1–8; a nova tentativa repetiu o erro. Pelo `topicKey` e pelas `tags`, 51 das 88 matérias analisadas no dia carregavam a resposta de outra matéria (o Unity herdou "mundo" de uma notícia sobre execução militar nos EUA). `src/editorial/answer-alignment.mjs` confere se o texto da resposta (headline, resumo, topicKey, tags) compartilha palavras distintivas com o título e o trecho da matéria. `resolveRowIds` em `ollama.mjs` devolve a resposta deslocada à única matéria do lote que ela descreve (`answer-realigned`) ou a descarta para a nova tentativa (`answer-mismatch`). Grande notícia sem resposta válida após as tentativas fica na editoria da fonte com o título original (`breaking-answer-unavailable`). Valores copiados do exemplo do prompt (`assunto-central`, `tag`) são ignorados.
2. **Revisão semântica cruzada.** 16 justificativas do revisor falavam de outra matéria (a do carro foi para Ciência com a justificativa de uma estreia da Netflix). Justificativa sem palavras em comum com a matéria vira `semantic-review · unverified`: o revisor não reclassifica nem rejeita, e a categoria da análise permanece. O prompt pede que a justificativa cite nomes da matéria.
3. **Título inventado e duplicata.** O feed da Exame chegava sem idioma (`und`), então o Copy Integrity não restaurava o título da fonte; `config/feeds.yml` declara `pt-BR`. O dedupe compara também os títulos originais (Rumo × Rumo: 0,74, limiar 0,72).

Sem evidência não há descarte: na análise, uma resposta só é descartada se tiver duas ou mais palavras distintivas não numéricas e nenhuma estiver na matéria (um `topicKey` parafraseado que mantém uma palavra da fonte passa); resposta em outra escrita (ex.: japonês → árabe) é aceita. Uma resposta que descreve claramente outra matéria do lote (duas palavras a mais do que com a declarada) é realinhada mesmo que compartilhe uma palavra genérica como "trailer". Nos dados de 09/12 a conferência marcou 16 revisões cruzadas e 2 títulos inventados, sem descartar indevidamente nenhuma resposta da análise; na revisão, ignorou 1 resposta correta (maioridade penal), que só manteve a categoria da análise. Caches de análise (v8) e revisão (v3) versionados. Mais descartes significam mais tentativas: a análise fica mais lenta e uma editoria pode sair curta. Não corrigido: o grupo `breaking-2` juntou assuntos diferentes ("google lanca nano premio" com o prêmio CAU/DF).

## Correções 5.7.3 (10/12/2026)

A edição de 10/12, primeira com a 5.7.2, saiu completa (22 de 22; 111 respostas realinhadas, 79 descartadas), mas duas matérias ficaram em editorias erradas por regra, não por erro do modelo:

1. **Grande notícia presa ao foco da fonte.** "São Paulo x Palmeiras: onde assistir… Paulistão Feminino", do Olhar Digital (fonte estrita de tecnologia), foi analisada como futebol e a revisão confirmou esportes (0,98), mas `breaking-focus-remapped` a forçou para Mobile & Gadgets. `clusterCoversCategory` em `breaking.mjs` mantém a categoria fora do foco quando a família dela está entre as famílias do grupo (`breaking-cluster-category-kept`); na revisão semântica vale o mesmo. Se o grupo não cobre a família, o remapeamento para a editoria da fonte continua (a Cosan na Exame segue em Economia).
2. **Revisão correta ignorada.** "IA fortalece hackers" saiu em Saúde: a justificativa do revisor ("não tem relação com saúde") compartilhava só "hackers" com a matéria e foi marcada como cruzada. Uma palavra em comum agora basta quando nenhuma outra matéria do lote combina mais com a justificativa, e palavras da taxonomia (nomes e slugs de categoria) não contam como evidência. Em 12-09 as 16 justificativas cruzadas continuam detectadas e a da maioridade penal deixou de ser falso positivo; em 12-10 as 51 marcadas são todas cruzadas.

Cache de análise v9. A revisão semântica cruzou cerca de metade das justificativas em 12-10: abster-se é seguro, mas ela corrige pouco; lotes menores na revisão são o próximo passo. Classificações discutíveis com revisão alinhada (BTC em Economia, montadoras em Política) são julgamento do modelo e não foram alteradas.

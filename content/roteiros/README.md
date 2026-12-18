# Roteiros embutidos

Cada `*.yaml` desta pasta vira um tema publicado. A cada subida, o servidor grava os temas embutidos
que a instalação ainda não recebeu (e os itens novos de `content/shared`), sem nunca alterar o que já
existe: editar um YAML de um tema que a instalação já tem não muda o tema dela, e um tema embutido que
saiu do armazenamento não volta (a regra completa está no cabeçalho de `src/server/themeContent.ts`). Um tema
novo precisa de um `id` novo. A conversão está em `src/core/interview/themeConvert.ts`
(`roteiroToBundle`, `roteirosToBundles`) e o seed em `src/server/themeContent.ts`.

Para validar um arquivo novo (carrega TODOS os roteiros, valida com os validadores reais e monta o
prompt e o contexto da sessão em todos os níveis):

```bash
node --test src/core/interview/builtinRoteiros.test.ts
```

O erro diz o arquivo e o campo. Antes de entregar, rode também `npm run typecheck` e `npm test`.

## Regras

- Um arquivo por roteiro. O nome do arquivo é o `id` com `.yaml`.
- `id` em kebab-case (`[a-z0-9-]`), único. O id vira o id do tema, exceto `mock-rapido-a1`, que por
  compatibilidade vira `screening-call`. Não use `job`, `closing` nem ids começados por `e2e-` ou
  `contract-` (reservados ou usados pelos testes).
- A empresa de prática é uma só para o app inteiro: só `mock-rapido-a1.yaml` declara
  `empresa_ficticia`. Os outros roteiros NÃO declaram (o seed falha se dois declararem).
- Toda `foco_gramatical` e toda `checagens` precisam existir em `content/shared/regras-gramaticais.yaml`.
- Campos desconhecidos são recusados (nada é descartado em silêncio).
- Nada de nomes reais de escolas, cursos, professores ou alunos, nem a origem do material.

## Campos do roteiro

| Campo | Obrigatório | Idioma | O que é |
|---|---|---|---|
| `id` | sim | — | id do tema (ver regras) |
| `titulo` | sim | inglês ou pt (curto) | título mostrado no Lobby |
| `descricao` | não | pt-BR | uma frase que começa pelo nível (o Lobby não mostra o nível): `"A2 · 3 blocos (...), cerca de 7 minutos."` |
| `tipo` | não | — | `screening` (padrão), `behavioral`, `technical`, `closing`, `custom`. Define a ordem na entrevista com vários temas; os blocos de um tema `closing` vão para o encerramento |
| `nivel` | sim | — | rótulo livre, ex. `A1-A2` |
| `nivel_pacote` | não | — | nível CEFR (`A1`..`C2`) do pacote de apoio feito com os campos dos blocos; padrão `A1` |
| `duracao_entrevista_min` | não | — | minutos (1 a 60); padrão 6 |
| `entrevistador.cargo` | sim | inglês | ex. `Talent Acquisition Partner` |
| `entrevistador.tom` | não | pt-BR | uma frase |
| `empresa_ficticia` | só no `mock-rapido-a1` | — | ver regras |
| `regras_entrevistador` | não | pt-BR | lista; guardada, mas o prompt atual usa regras fixas |
| `regras_coach` | sim | pt-BR | `idioma`, `ajuda_gradual` (lista de `nivel` 1-3 + `acao`), `regra` |
| `blocos` | sim | — | 1 a 20 blocos, na ordem da entrevista |
| `erros_comuns` | não | inglês + pt | lista de `{ errado, certo, explicacao? }` do pacote base |
| `pacotes` | não | — | pacotes de apoio de outros níveis (ver abaixo) |
| `exemplo_referencia` | não | inglês | diálogo modelo inteiro, só para o coach |
| `fase_feedback`, `fase_repeticao` | não | pt-BR | ignorados pelo app (podem ficar) |

## Campos de cada bloco

| Campo | Obrigatório | Idioma | O que é |
|---|---|---|---|
| `id` | sim | — | `[a-z0-9_-]`, único no roteiro |
| `titulo` | sim | inglês | ex. `2. Why this job` |
| `proposito` | não | pt-BR | o que o bloco avalia (uma linha) |
| `pergunta` | sim | inglês | a pergunta principal |
| `intencao` | não | pt-BR | o que a pergunta realmente quer saber |
| `variacoes` | não | inglês | outras formas da mesma pergunta |
| `followups` | não | inglês | perguntas curtas de acompanhamento |
| `estrutura` | não | — | `STAR`, `PAR`, `direct-detail-link`, `definition-example-tradeoff` ou `free` |
| `chunks` | não | inglês | moldes de frase com `[lacunas em pt]`; lista, ou mapa `S/T/A/R` quando `estrutura: STAR` (em `PAR`, lista) |
| `chunks_followup` | não | inglês | moldes para responder o follow-up |
| `vocabulario` | não | inglês | mapa `categoria_em_pt` → lista de opções para as lacunas |
| `explicacao` | não | pt-BR | explicação curta que o coach pode mostrar |
| `resposta_modelo` | não | inglês | resposta modelo do bloco (só o coach) |
| `pergunta_simples` | não | inglês | versão mais simples da pergunta para este nível |
| `foco_gramatical` | não | — | id de um foco em `regras-gramaticais.yaml` |
| `checagens` | não | — | ids de checagens em `regras-gramaticais.yaml` |
| `espera_pergunta_do_candidato` | não | — | `true` no bloco final em que o candidato faz uma pergunta. Numa entrevista com vários temas esse bloco vai para o encerramento |

`chunks`, `chunks_followup`, `vocabulario`, `explicacao`, `resposta_modelo` e `pergunta_simples` vão
para o pacote de apoio do nível `nivel_pacote`.

## Pacotes de outros níveis

```yaml
pacotes:
  - nivel: B1                  # diferente de nivel_pacote e dos outros pacotes
    blocos:
      - id: feedback           # um bloco que existe no roteiro
        chunks: ["At first, I felt [sentimento], but I realized [aprendizado]."]
        vocabulario: { sentimentos: ["frustrated", "surprised"] }
    erros_comuns: [{ errado: "...", certo: "..." }]
    exemplo_referencia: |
      Recruiter: "..."
```

Na sessão vale o pacote de nível mais alto que não passe do nível do aluno; abaixo do menor pacote o
tema roda sem apoio. Por isso o pacote base costuma ser `A1` (ou `A2` em roteiros mais difíceis).

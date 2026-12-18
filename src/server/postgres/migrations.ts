// Esquema do Interview Lab no Postgres, em migrations numeradas e embutidas no código (o servidor é
// um bundle: não há arquivos .sql copiados para a imagem).
//
//   users               quem pode usar o sistema (o aluno é achado pelo e-mail do login central)
//   profiles            um perfil por usuário (JSON)
//   interview_sessions  uma linha por entrevista: o que "Minhas entrevistas" mostra e quais arquivos
//                       da sessão estão no S3
//   connector_tokens    um token do conector MCP por usuário (só o sha256)
//   user_settings       preferências de cada usuário (gravar a chamada em vídeo, nível de inglês);
//                       sem linha = padrão
//   system_settings     configuração do sistema, numa linha só (limite de duração do vídeo por chamada)
//   interview_themes, interview_theme_versions, theme_level_packs, grammar_points, survival_phrases,
//   practice_companies  temas de entrevista e o conteúdo deles (src/shared/themes.ts), globais
//   english_level_profiles  perfis de nível (A1..C2) que o admin ajustou (src/shared/levelProfiles.ts);
//                       sem linha = o padrão do código
//   student_documents   CV e LinkedIn do aluno em Markdown, um de cada tipo por usuário
//                       (src/shared/studentDocuments.ts); o arquivo original nunca é guardado
//   content_imports     textos importados à espera do rascunho do agente (src/shared/contentImports.ts)
//   interview_sessions.context_snapshot  o que o contexto da sessão usou (src/core/interview/context.ts)
//   job_targets         vagas-alvo do aluno (src/shared/jobTargets.ts)
//   builtin_themes_offered  ids dos temas embutidos que o seed da subida já ofereceu a esta instalação
//                       (src/server/themeContent.ts); um tema apagado pelo admin não volta
//
// Regras: uma migration aplicada nunca é editada; mudança de esquema é sempre uma migration nova, no
// fim da lista. Cada uma roda numa transação, junto com o registro em `schema_migrations`.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'esquema_inicial',
    sql: `
      CREATE TABLE users (
        -- Texto, e não uuid: o id vira nome de pasta e prefixo no S3 e precisa caber na regex de ids
        -- do servidor (USER_ID_RE); o usuário do login de desenvolvimento tem o id fixo "dev".
        id         text PRIMARY KEY DEFAULT gen_random_uuid()::text
                   CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
        email      text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND email <> ''),
        name       text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE profiles (
        user_id    text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
        data       jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE interview_sessions (
        -- Id da sessão de entrevista (ou da gravação de teste), gerado pelo servidor.
        id            text PRIMARY KEY CHECK (id ~ '^[0-9a-f-]{36}$'),
        user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        -- Pasta da sessão: a de trabalho local e o prefixo dos arquivos no S3.
        folder        text NOT NULL CHECK (folder ~ '^[0-9A-Za-z-]{1,100}$'),
        roteiro_id    text,
        roteiro_title text,
        started_at    timestamptz,
        ended_at      timestamptz,
        end_reason    text,
        student_turns integer,
        duration_ms   bigint,
        has_recording boolean NOT NULL DEFAULT false,
        has_video     boolean NOT NULL DEFAULT false,
        -- none | stored (no S3) | local (ainda só no disco do servidor; a próxima subida reenvia)
        video_status  text NOT NULL DEFAULT 'none' CHECK (video_status IN ('none', 'stored', 'local')),
        video_bytes   bigint,
        -- Arquivos da sessão que estão no S3: nome → tamanho em bytes.
        stored_files  jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        UNIQUE (user_id, folder)
      );
      CREATE INDEX interview_sessions_user_started_idx ON interview_sessions (user_id, started_at DESC);

      CREATE TABLE connector_tokens (
        user_id    text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
        token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    version: 2,
    name: 'preferencias_do_usuario',
    sql: `
      -- Preferências que o aluno escolhe na tela de Configurações. Quem nunca mexeu não tem linha, e
      -- vale o padrão de cada coluna.
      CREATE TABLE user_settings (
        user_id      text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
        -- Gravar a chamada em vídeo. Desligada por padrão: só a transcrição e as legendas são guardadas.
        record_video boolean NOT NULL DEFAULT false,
        updated_at   timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    version: 3,
    name: 'admin_e_configuracao_do_sistema',
    sql: `
      -- Admin do sistema: pode mudar a configuração abaixo. O usuário de SEED_ADMIN_EMAIL é promovido
      -- na subida do servidor; os outros, só direto no banco.
      ALTER TABLE users ADD COLUMN is_admin boolean NOT NULL DEFAULT false;

      -- Configuração do sistema, uma só para todos. A chave só aceita "true": a tabela tem no máximo
      -- uma linha.
      CREATE TABLE system_settings (
        id                    boolean PRIMARY KEY DEFAULT true CHECK (id),
        -- Limite de duração do vídeo por chamada, em minutos. Ao chegar a ele o vídeo para; a
        -- chamada, as legendas e a transcrição seguem.
        recording_max_minutes integer NOT NULL DEFAULT 40 CHECK (recording_max_minutes BETWEEN 1 AND 180),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        -- Quem mudou por último (null: ninguém ainda, ou o usuário foi apagado).
        updated_by            text REFERENCES users (id) ON DELETE SET NULL
      );
      INSERT INTO system_settings (id) VALUES (true);
    `,
  },
  {
    version: 4,
    name: 'temas_de_entrevista',
    sql: `
      -- Temas de entrevista (os antigos "roteiros"): o núcleo comum em core (jsonb, validado por
      -- validateTheme). Globais por enquanto; owner_user_id fica para temas de um aluno no futuro.
      CREATE TABLE interview_themes (
        id            text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(id) <= 80),
        owner_user_id text REFERENCES users (id) ON DELETE CASCADE,
        status        text NOT NULL CHECK (status IN ('draft', 'published')),
        version       integer NOT NULL CHECK (version >= 1),
        core          jsonb NOT NULL,
        -- Quem mudou por último (null: o seed, ou o usuário foi apagado).
        updated_by    text REFERENCES users (id) ON DELETE SET NULL,
        updated_at    timestamptz NOT NULL DEFAULT now()
      );

      -- O que foi publicado, versão por versão: a sessão guarda a versão que usou.
      CREATE TABLE interview_theme_versions (
        theme_id     text NOT NULL REFERENCES interview_themes (id) ON DELETE CASCADE,
        version      integer NOT NULL CHECK (version >= 1),
        snapshot     jsonb NOT NULL,
        published_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (theme_id, version)
      );

      -- Pacote de apoio de um tema para um nível (vale para ele e os de cima, até o próximo pacote).
      CREATE TABLE theme_level_packs (
        theme_id   text NOT NULL REFERENCES interview_themes (id) ON DELETE CASCADE,
        level      text NOT NULL CHECK (level IN ('A1', 'A2', 'B1', 'B2', 'C1', 'C2')),
        data       jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (theme_id, level)
      );

      -- Bibliotecas globais, na ordem de position.
      CREATE TABLE grammar_points (
        id         text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+([_-][a-z0-9]+)*$'),
        position   integer NOT NULL,
        data       jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE survival_phrases (
        id         text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+([_-][a-z0-9]+)*$'),
        position   integer NOT NULL,
        data       jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      -- Empresas de prática (fictícias). Uma só é a padrão.
      CREATE TABLE practice_companies (
        id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
        name        text NOT NULL CHECK (name <> ''),
        sector      text NOT NULL DEFAULT '',
        description text NOT NULL DEFAULT '',
        role        text NOT NULL DEFAULT '',
        stack       text[] NOT NULL DEFAULT '{}',
        team        text NOT NULL DEFAULT '',
        is_default  boolean NOT NULL DEFAULT false,
        updated_at  timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX practice_companies_one_default_idx ON practice_companies (is_default) WHERE is_default;
    `,
  },
  {
    version: 5,
    name: 'perfis_de_nivel',
    sql: `
      -- Nível de inglês do aluno (CEFR). Quem já tinha linha fica com o padrão A1 (o conteúdo antigo
      -- era escrito para A1-A2).
      ALTER TABLE user_settings ADD COLUMN english_level text NOT NULL DEFAULT 'A1'
        CHECK (english_level IN ('A1', 'A2', 'B1', 'B2', 'C1', 'C2'));

      -- Perfil de um nível ajustado pelo admin: o perfil inteiro em data (validado por
      -- validateLevelProfile). Sem linha, vale o padrão do código (DEFAULT_LEVEL_PROFILES).
      CREATE TABLE english_level_profiles (
        level      text PRIMARY KEY CHECK (level IN ('A1', 'A2', 'B1', 'B2', 'C1', 'C2')),
        data       jsonb NOT NULL,
        -- Quem mudou por último (null: o usuário foi apagado).
        updated_by text REFERENCES users (id) ON DELETE SET NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    version: 6,
    name: 'contexto_da_sessao',
    sql: `
      -- O que o contexto da entrevista usou (src/core/interview/context.ts, ContextSnapshot): temas e
      -- versões, nível, hash do perfil de nível e do cartão do aluno, empresa, plano de blocos e o
      -- tamanho estimado dos pacotes. Só ids e hashes: o texto do cartão nunca entra aqui. null =
      -- sessão de antes desta migração (ou com o prompt antigo).
      ALTER TABLE interview_sessions ADD COLUMN context_snapshot jsonb
        CHECK (context_snapshot IS NULL OR jsonb_typeof(context_snapshot) = 'object');
    `,
  },
  {
    version: 7,
    name: 'documentos_do_aluno',
    sql: `
      -- CV and LinkedIn as editable Markdown (src/shared/studentDocuments.ts), one of each kind per
      -- user. The original file is never stored: the browser extracts the text. Personal data.
      CREATE TABLE student_documents (
        user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        kind        text NOT NULL CHECK (kind IN ('cv', 'linkedin')),
        -- MAX_STUDENT_DOCUMENT_BYTES (30 KB, UTF-8).
        markdown    text NOT NULL CHECK (octet_length(markdown) <= 30720),
        source_name text NOT NULL DEFAULT '',
        updated_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, kind)
      );

      -- Profiles: the old single STAR story (projeto_star) becomes the first item of "stories"
      -- (src/core/profile.ts reads it the same way, so this only keeps the stored data clean). An
      -- all-empty projeto_star becomes no story.
      UPDATE profiles
         SET data = (data - 'projeto_star') || jsonb_build_object(
               'stories',
               CASE
                 WHEN coalesce(btrim(data #>> '{projeto_star,situacao}'), '') = ''
                  AND coalesce(btrim(data #>> '{projeto_star,tarefa}'), '') = ''
                  AND coalesce(btrim(data #>> '{projeto_star,acao}'), '') = ''
                  AND coalesce(btrim(data #>> '{projeto_star,resultado}'), '') = ''
                 THEN '[]'::jsonb
                 ELSE jsonb_build_array(jsonb_build_object(
                   'id', 'story-1',
                   'title', '',
                   'S', coalesce(data #>> '{projeto_star,situacao}', ''),
                   'T', coalesce(data #>> '{projeto_star,tarefa}', ''),
                   'A', coalesce(data #>> '{projeto_star,acao}', ''),
                   'R', coalesce(data #>> '{projeto_star,resultado}', '')
                 ))
               END),
             updated_at = now()
       WHERE data ? 'projeto_star' AND (NOT data ? 'stories' OR data -> 'stories' = 'null'::jsonb);
      -- A profile that already has stories ignores projeto_star: drop the leftover.
      UPDATE profiles SET data = data - 'projeto_star' WHERE data ? 'projeto_star';
    `,
  },
  {
    version: 8,
    name: 'importacoes_de_conteudo',
    sql: `
      -- Text the user imported (from a PDF, a DOCX or pasted) for their own Claude to turn into a JSON
      -- draft (MCP prompt draft-content, or copy and paste). The source text is erased when the import
      -- is applied or discarded; only its label stays.
      CREATE TABLE content_imports (
        id           uuid PRIMARY KEY,
        user_id      text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        target       text NOT NULL CHECK (target IN ('theme', 'level-pack', 'cv', 'linkedin', 'job')),
        params       jsonb NOT NULL DEFAULT '{}',
        source_label text NOT NULL DEFAULT '',
        source_text  text,
        status       text NOT NULL CHECK (status IN ('pending', 'drafted', 'applied', 'discarded')),
        draft        jsonb,
        review       jsonb,
        drafted_via  text CHECK (drafted_via IN ('mcp', 'paste')),
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now(),
        CHECK (status IN ('pending', 'drafted') OR source_text IS NULL)
      );
      CREATE INDEX content_imports_user_idx ON content_imports (user_id, status, created_at);
    `,
  },
  {
    version: 9,
    name: 'vagas_alvo',
    sql: `
      -- Job targets (src/shared/jobTargets.ts): a posting the student pasted, its requirements and the
      -- cross-reference with their CV (match_notes), drafted by the student's own Claude (content import
      -- target 'job') or edited by hand. Personal data, at most MAX_JOB_TARGETS (20) per user (checked
      -- by the server). The posting text never reaches a prompt whole.
      CREATE TABLE job_targets (
        id           uuid PRIMARY KEY,
        user_id      text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        title        text NOT NULL,
        company      text NOT NULL DEFAULT '',
        company_mode text NOT NULL DEFAULT 'real' CHECK (company_mode IN ('real', 'fictional')),
        -- MAX_JOB_MARKDOWN_BYTES (30 KB, UTF-8).
        markdown     text NOT NULL CHECK (octet_length(markdown) <= 30720),
        requirements jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(requirements) = 'array'),
        match_notes  jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(match_notes) = 'array'),
        archived     boolean NOT NULL DEFAULT false,
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX job_targets_user_idx ON job_targets (user_id, created_at);
    `,
  },
  {
    version: 10,
    name: 'temas_embutidos_oferecidos',
    sql: `
      -- Built-in theme ids (content/roteiros/*.yaml) the boot seed already offered to this install
      -- (src/server/themeContent.ts). A theme whose id is here is never inserted again, so one an admin
      -- deleted stays deleted. No foreign key: the row outlives the theme. Empty on an install seeded by
      -- the older code; the seed then counts the stored themes and screening-call as offered.
      CREATE TABLE builtin_themes_offered (
        theme_id   text PRIMARY KEY,
        offered_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
];

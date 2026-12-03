# Import do histórico do WordPress / LearnDash

Scripts de uso único que passaram os utilizadores e o histórico do WP (dump `academybial_db_*.sql`) para a BD do eLearning.
**Só fazem SQL: não usam o módulo de e-mail nem as rotas, por isso nunca enviam e-mails.** Mesmo assim, desligue o envio (SMTP/Brevo)
nas definições do ambiente enquanto corre os passos, e só o volte a ligar no fim.

## Antes de começar

1. Carregue o dump numa BD local temporária chamada `wp_import` (MySQL em `127.0.0.1:3307`, utilizador `root`).
2. Tenha a BD local `academy_local` com o esquema atual (`npm run migrate`).
3. Para a staging, `server/.env.staging` tem de apontar para a staging. **Faça um `mysqldump` antes de cada passo `--apply`.**

## Como correr cada passo

Todos aceitam `--target=local|staging` e `--apply`.
Sem `--apply` fazem um ensaio (correm tudo numa transação e desfazem). Na staging recusam correr sem `--apply`: ensaie sempre na local primeiro.

| Ordem | Script | O que faz |
|---|---|---|
| 1 | `import-wp-history.js` | Utilizadores (estado: `approved`, `inactive` → não aprovado + `is_deleted = 1`, `awaiting_admin_review` → pendente), inscrições, conclusões e tentativas de testes. Idempotente: utilizadores já existentes (pelo e-mail) não são alterados. Mapeia cursos WP → cursos novos em `COURSE_MAP`. |
| 2 | `fix-wp-legacy-tests.js` | No WP o curso era sempre o mesmo e o teste mudava todos os anos. Só as tentativas do quiz com o mesmo título do teste atual ficam nesse teste; as das edições antigas passam a `activity_type = 'legacy_test'` (sem teste, guardam a nota original em `meta_data.legacy`). |
| 3 | `wp-neufil-and-special-courses.js` | Teste do curso NEUFIL (id 63) igual ao do WP; cria os 7 cursos "Teste Especial" (clones do curso PT do produto, restritos a uma pessoa). Ids dos cursos e e-mail da pessoa estão fixos no topo do script: confirme-os. |
| 4 | `convert-to-history.js` | Tudo o que é de um ano anterior ao atual passa para a tabela `course_history` (um registo por aluno e curso, com a melhor nota e a data de conclusão para o certificado) e a atividade respetiva é apagada. O ano atual fica como cursos normais. Precisa da migração `2026-12-03-course-history.sql` (na staging: `npm run migrate:staging`). Ignora os cursos com `id >= 200` (Teste Especial). |

Exemplo:

```bash
cd server
node scripts/wp-import/import-wp-history.js --target=local           # ensaio
node scripts/wp-import/import-wp-history.js --target=local --apply   # grava na local
node scripts/wp-import/import-wp-history.js --target=staging --apply # staging (com backup feito)
```

## Scripts intermédios (só para referência)

Na staging correram ainda, entre os passos 2 e 4, estes 3 scripts. Já não são necessários se for para converter tudo em histórico. Usam ids e nomes fixos desses dados.

- `import-wp-editions.js`: cria um curso por edição/ano de cada teste antigo.
- `merge-editions-into-current.js`: junta 6 edições recentes nos cursos atuais.
- `split-multi-year-editions.js`: separa edições com tentativas de vários anos.

## Avisos

- Há valores fixos que dependem destes dados (ids de cursos, `COURSE_MAP`, e-mail do curso especial). Reveja-os antes de correr noutro ambiente.
- A sequência dos 4 passos principais **não foi corrida de ponta a ponta numa BD limpa**. Em especial, o `convert-to-history.js` só trata tentativas `test`: as `legacy_test` de anos anteriores que o passo 2 crie ficam por converter. Ensaie tudo na BD local e confira os números antes de gravar.
- Depois de converter, confirme no ecrã de resultados de um aluno (ano atual + botão "Histórico") e no certificado de uma linha do histórico.

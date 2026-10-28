# Cobraqui multi-tenant — desenho, decisões e estado

Estado a 12/11/2026. A proposta original (secções 1 a 9) foi aprovada com as decisões da secção 10. As fases 0 a 4 estão implementadas e verificadas (secção 12). A gestão das empresas pela equipa Cobraqui (fase 5, sem a eliminação definitiva) está na secção 14; o que falta, na secção 13.

**Vocabulário.** No Cobraqui, *organização* já significa **credor** (`organizations`). Para não confundir, o cliente SaaS chama-se **tenant** no código e **Empresa** no ecrã. Um tenant é uma empresa de cobrança (ou uma empresa que cobra as suas próprias dívidas) com os seus credores, devedores, agentes e réguas.

**Como foi feito o levantamento.** Apliquei as 21 migrações numa base PostgreSQL 16 vazia e inventariei o resultado: **54 tabelas**, 0 vistas, 0 vistas materializadas, 8 triggers e 4 funções próprias (o resto são funções das extensões `pg_trgm` e `unaccent`). Em produção existe ainda `schema_migrations`, gerida pelo TypeORM. Do lado da aplicação: 53 classes com acesso directo à base de dados (repositórios e alguns controladores), 48 ficheiros com SQL escrito à mão (296 chamadas `.query(`), 13 ficheiros que usam o `CriteriaCompiler`, 202 rotas em 24 controladores, 7 jobs agendados e 6 handlers da fila de envio.

---

## 1. Achados que condicionam o desenho

Provei estes pontos num PostgreSQL de teste com 100 000 facturas em 2 tenants:

| # | Verificação | Resultado |
|---|---|---|
| 1 | A API liga-se como `postgres` (`.env.example`, `docker-compose.yml`). Superutilizador com RLS `FORCE` | **Vê os 100 000 registos.** O superutilizador ignora sempre o RLS. |
| 2 | Papel de aplicação sem privilégios, tenant 1 | Vê só os 50 000 do tenant 1 |
| 3 | Mesmo papel, sem tenant definido | **0 registos** (falha fechada) |
| 4 | Tenant 1 insere uma linha com `tenant_id = 2` | Recusado pela política |
| 5 | Tenant 2 liga uma factura ao devedor do tenant 1, com **chave estrangeira composta** | Recusado |
| 5b | O mesmo com uma **chave estrangeira simples** e RLS activo | **Aceite.** As verificações de chave estrangeira ignoram o RLS. |
| 6 | Tenant 1 altera ou apaga dados do tenant 2 | 0 linhas afectadas |
| 7 | Devedor com o mesmo nome em dois tenants, com índice único `(tenant_id, nome)` | Permitido |
| 8 | `set_config('app.tenant_id', …, true)` dentro de uma transacção | Desaparece no COMMIT, sem passar para a ligação seguinte |
| 9 | Plano de execução com a política activa | Usa o índice `(tenant_id, vencimento)` |

Consequências directas:

- **O RLS só protege se a API deixar de usar o superutilizador.** É o primeiro passo, antes de qualquer política.
- **As chaves estrangeiras compostas `(tenant_id, x_id)` não são opcionais.** Sem elas, um tenant consegue referenciar dados de outro (5b).
- **Há riscos de isolamento já existentes que não dependem do RLS:**
  - **`external_refs`** tem o índice único `(entity, external_id)`. Dois tenants com o mesmo `DocEntry` do SAP colidiriam, e a sincronização de um ligaria facturas do outro.
  - **`collection_policies` e `integration_settings`** só admitem uma linha (`CHECK (id = 1)`).
  - **47 índices únicos são globais.** Por exemplo, o email ou NIF de um devedor e a referência de uma factura impediriam dois tenants de terem o mesmo devedor ou a mesma referência.
  - **`currencies`** é editável por quem tem "Gerir catálogos", o que deixaria um tenant alterar moedas de todos.
  - **O ecrã da fila de envio (`/outbox`)** mostra mensagens de todos, com dados pessoais.
- **Lição das aulas 01 e 02, que se repete aqui.** Na versão Spring, um construtor de filtros sem nenhum critério ficava sem filtro de tenant. O mesmo risco existe no `CriteriaCompiler` e nas 296 consultas manuais. É por isso que o RLS entra como garantia na base de dados, e não só como filtro na aplicação.

---

## 2. Classificação das 54 tabelas

Legenda:

- **TO** (TENANT_OWNED): pertence a um tenant.
- **TD** (TENANT_DEPENDENT): herda o tenant de um pai.
- **SG** (SHARED_GLOBAL): referência partilhada por todos os tenants.
- **PO** (PLATFORM_OWNED): pertence à plataforma.

### Regras comuns a todas as tabelas TO e TD

Estas regras são aplicadas uma vez e verificadas por testes automáticos, para não depender de memória (secção 8):

1. **Coluna** `tenant_id int NOT NULL DEFAULT app_tenant_id() REFERENCES tenants(id)`. O valor por omissão vem do contexto do pedido. Sem contexto, a inserção falha por `NOT NULL`.
2. **Chave** `UNIQUE (tenant_id, id)` em cada tabela que é referenciada por outras.
3. **Chaves estrangeiras compostas** `(tenant_id, pai_id) → pai(tenant_id, id)`, em vez das chaves simples actuais. Para utilizadores, a referência passa a ser `(tenant_id, user_id) → tenant_memberships(tenant_id, user_id)`, o que garante que o agente pertence àquele tenant.
4. **Índices:** todos os índices passam a começar por `tenant_id`, e os únicos passam a ser únicos dentro do tenant.
5. **RLS** `ENABLE` + `FORCE`, com a política `tenant_id = app_tenant_id()` em `USING` e `WITH CHECK`.

Uso `tenant_id` também nas tabelas TD, em vez de o derivar do pai, por três razões:

- **Política RLS de uma linha**, sem subconsultas por pai.
- **Índices compostos utilizáveis** pelo planeador.
- **Sem risco de divergência:** a chave composta impede que o `tenant_id` de um filho seja diferente do do pai.

A redundância existe, mas está protegida pela própria base de dados.

### Identidade, acesso e plataforma

| Tabela | Classe | Relações | Estratégia e alterações | Únicos a rever | Backend | Frontend |
|---|---|---|---|---|---|---|
| users | **PO** | roles, organizations, categories | Passa a ser só identidade (email, palavra-passe, nome, `token_version`, bloqueio global). `role_id`, `organization_id` e `category_id` passam para `tenant_memberships`. Ganha `is_platform_admin`. | `email` e `phone_number` continuam globais | auth, users | login, utilizadores |
| login_attempts | PO | — | Sem alteração: é anterior à escolha do tenant e indexada pelo hash do email | — | auth | — |
| password_reset_tokens | PO | users | Sem alteração: a palavra-passe é da pessoa, não do tenant | — | auth | recuperar palavra-passe |
| permissions | SG | — | Catálogo vindo do código. Ganha `scope` (`TENANT` ou `PLATFORM`) para separar as permissões da plataforma. | `slug` global | access-control | perfis |
| roles | **TO** | — | Cada tenant tem os seus perfis. Os perfis de sistema (Administrador, Gestor, Agente) são copiados de um modelo ao criar o tenant, com `is_system`. | `(tenant_id, slug)`, `(tenant_id, lower(name))` | access-control | perfis |
| role_permissions | TD | roles, permissions | tenant_id + chave composta para `roles` | PK `(role_id, permission_id)` mantém-se | access-control | perfis |
| user_permissions | TD | users, permissions | As permissões individuais passam a ser por pertença: `(tenant_id, user_id) → tenant_memberships` | PK passa a `(tenant_id, user_id, permission_id)` | users | permissões individuais |
| categories | TO | — | Por tenant, com valores iniciais ao criar o tenant | `(tenant_id, lower(name))` | catalogs | catálogos |
| invoice_states | SG | — | Estados do sistema: sem alteração | — | catalogs | — |
| process_states | SG | — | Idem | — | catalogs | — |
| currencies | **SG** | — | Lista ISO gerida pela plataforma. A edição sai do tenant. A moeda base passa de `BASE_CURRENCY_CODE` (variável de ambiente, 3 usos) para a configuração do tenant. | `code` global | catalogs, dashboard, reports | moedas (só plataforma) |
| idempotency_keys | TO | — | tenant_id, e o âmbito inclui o tenant (o mesmo utilizador em dois tenants não pode reaproveitar uma resposta) | `(tenant_id, scope, key)` | idempotência | — |
| outbox_messages | PO | — | Infraestrutura partilhada sem RLS (o despachante serve todos). Ganha `tenant_id` como etiqueta, e o handler corre no contexto desse tenant. O ecrã `/outbox` passa a filtrar pelo tenant, ou fica só para a plataforma. | `dedup_key` passa a incluir o tenant | messaging | fila de envio |
| inbox_messages | PO | — | Indexada pelo id da mensagem: sem alteração | — | messaging | — |
| audit_logs | **TO** | — | `tenant_id` pode ficar vazio só para eventos da plataforma (criar ou suspender um tenant). O tenant vê só os seus eventos; a plataforma usa o seu próprio papel. O trigger de imutabilidade mantém-se. | — | audit | auditoria |
| notifications | TO | users | Pertence ao par utilizador + tenant. Índice `(tenant_id, user_id, created_at)`. | — | notifications | sino |

### Credores, devedores e carteiras

| Tabela | Classe | Relações | Estratégia e alterações | Únicos a rever | Backend | Frontend |
|---|---|---|---|---|---|---|
| organizations (credores) | TO | — | Por tenant | `name`, `email` e `phone_number` passam a ser únicos por tenant | organizations | credores |
| debtor_types | TO | — | Por tenant, com valores iniciais | `(tenant_id, lower(name))` | catalogs | catálogos |
| contact_types | TO | — | Idem | idem | catalogs | catálogos |
| payment_methods | TO | — | Por tenant (são as contas e métodos da empresa) | idem | payments | métodos de pagamento |
| debtors | TO | organizations, debtor_types | Chaves compostas para credor e tipo | `email`, `nif`, `phone_number` e `name` passam a ser únicos por tenant | debtors | devedores |
| debtor_contact_persons | TD | debtors | composta | `(tenant_id, debtor_id)` | debtors | ficha do devedor |
| debtor_contact_restrictions | TD | debtors, users | composta (devedor e pertença) | `(tenant_id, debtor_id, channel)` activos | debtors | oposição a contacto |
| debtor_credit_entries | TO | debtors, negotiations, organizations, payments | compostas. Registo financeiro imutável: o trigger mantém-se. | — | creditor-accounts | crédito do devedor |
| wallet_agents | TO | users ×2 | Agente → gestor dentro do tenant. Chaves compostas para pertenças. | `(tenant_id, agent_id)` | wallets | equipa |
| user_wallets | TO | debtors, users | compostas | `(tenant_id, debtor_id)` | wallets | carteira |

### Facturas, processos e contactos

| Tabela | Classe | Relações | Estratégia e alterações | Únicos a rever | Backend | Frontend |
|---|---|---|---|---|---|---|
| invoices | TO | debtors, currencies, invoice_states, users | compostas para devedor e criador | `(tenant_id, lower(reference_number))` | invoices, imports, integrations | facturas |
| invoice_disputes | TD | invoices, processes, users | compostas | `(tenant_id, invoice_id)` abertas | invoice-disputes | disputas |
| processes | TO | debtors, process_states | composta | `(tenant_id, debtor_id)` abertos | processes | processos |
| process_invoices | TD | processes, invoices | compostas | `(tenant_id, invoice_id)` | processes | processo |
| process_assignments | TD | processes, users | compostas (processo e pertença) | `(tenant_id, process_id)` | processes | atribuição |
| process_transfers | TD | processes, users | compostas | — | processes | transferências |
| contacts | TD | processes, contact_types, users | compostas | — | processes | contactos |

### Negociações e dinheiro

| Tabela | Classe | Relações | Estratégia e alterações | Únicos a rever | Backend | Frontend |
|---|---|---|---|---|---|---|
| negotiations | TO | negotiations (anterior), users | compostas (incluindo a auto-referência) | `(tenant_id, previous_negotiation_id)` | negotiations | negociações |
| negotiation_processes | TD | negotiations, processes | compostas | `(tenant_id, negotiation_id, process_id)` e `(tenant_id, process_id)` activas | negotiations | — |
| negotiation_installments | TD | negotiations | composta | `(tenant_id, negotiation_id, installment_number)` | negotiations | parcelas |
| payments | TO | debtors, negotiations, installments, organizations, payment_methods, currencies, users | compostas; a regra dos quatro olhos mantém-se | `(tenant_id, payment_method_id, lower(reference))` | payments | pagamentos |
| payment_allocations | TD | payments, negotiations, installments | compostas | — | payments | — |
| creditor_ledger_entries | TO | organizations, payments, settlements | compostas; imutável | `(tenant_id, reversal_of_id)` | creditor-accounts | conta-corrente |
| creditor_settlements | TO | organizations, payment_methods, users | compostas | `(tenant_id, payment_method_id, lower(reference))` | creditor-accounts | acertos |
| collection_costs | TO | organizations, users | compostas | — | reports | custos |

### Réguas e lembretes

| Tabela | Classe | Relações | Estratégia e alterações | Únicos a rever | Backend | Frontend |
|---|---|---|---|---|---|---|
| collection_policies | **TO** | users | **Linha única → uma por tenant.** Sai o `CHECK (id = 1)` e a chave passa a ser `tenant_id`. É criada ao criar o tenant. | — | collection-policies | régua master |
| collection_policy_step_rules | TD | collection_policies | composta | `(tenant_id, policy_id, action_type)` | collection-policies | régua master |
| collection_reminder_rules | TD | collection_policies | composta | — | collection-ladders | lembretes |
| collection_reminder_executions | TD | rules, debtors, processes, users | compostas | `(tenant_id, rule_id, target_type, target_id)` | collection-ladders | lembretes a enviar |
| collection_ladders | TO | users | composta (dono = pertença) | `(tenant_id, owner_user_id)` activa | collection-ladders | réguas |
| collection_ladder_steps | TD | collection_ladders | composta | `(tenant_id, ladder_id, day_offset)` | collection-ladders | réguas |
| collection_ladder_executions | TD | ladders, steps, processes, contacts, users | compostas | `(tenant_id, process_id, step_id)` | collection-ladders | tarefas |

### Integração ERP e importações

| Tabela | Classe | Relações | Estratégia e alterações | Únicos a rever | Backend | Frontend |
|---|---|---|---|---|---|---|
| integration_settings | **TO** | users | **Linha única → uma por tenant.** A regra "uma integração por instalação" passa a "uma por tenant". As credenciais continuam cifradas; recomendo uma chave derivada por tenant. | — | integrations | integração |
| integration_runs | TO | users | — | — | integrations | integração |
| integration_review_items | TD | runs, invoices, processes, users | compostas | `(tenant_id, kind, external_id)` abertos | integrations | revisões |
| integration_company_creditors | TD | organizations | composta | — | integrations | — |
| external_refs | **TO** | — | **Corrige a colisão entre tenants.** `local_id` passa a ser verificado dentro do tenant. | `(tenant_id, entity, external_id)` e `(tenant_id, entity, local_id)` | integrations | — |
| import_batches | TO | users | compostas; os ficheiros vão para a pasta do tenant | — | imports | importações |

### Triggers e funções existentes

- **`forbid_delete` e `audit_logs_immutable`** (7 tabelas) impedem apagar registos financeiros e de auditoria. Continuam como estão para os tenants. A eliminação definitiva de um tenant precisa de uma excepção controlada: o trigger só permite apagar quando o papel de eliminação da plataforma marcou explicitamente aquele tenant para eliminação (secção 6.5).
- **`outbox_notify`:** sem alteração.
- **`f_unaccent` e as extensões:** globais, sem dados.

### Tabelas novas

| Tabela | Classe | Para quê |
|---|---|---|
| tenants | PO | Empresa: nome, dados legais, NIF, estado, datas de teste/activação/suspensão/eliminação, configuração (moeda base, fuso). Chave interna `int`, mais um `public_id uuid` para os ecrãs da plataforma. |
| tenant_memberships | PO+TO | Utilizador ↔ tenant: perfil, gestor sim/não (vem do perfil), credor (para utilizadores de credor), categoria, estado, `is_owner`, quem criou e quando, activação e desactivação. Único `(tenant_id, user_id)`. |
| tenant_status_history | PO | Cada mudança de estado: de, para, motivo, quem, quando |
| plans / tenant_subscriptions | PO | Plano, período, estado da assinatura (registo apenas; sem gateway de pagamento nesta fase) |
| job_runs | PO | Histórico de cada job por tenant (início, fim, resultado, erro). Resolve também os gargalos 2 e 3 da análise de 10/11. |
| tenant_purge_progress | PO | Progresso retomável da eliminação definitiva, tabela a tabela |

---

## 3. Autenticação: o que existe e como se estende

### Hoje

1. **Login** (`LoginUseCase`): valida email e palavra-passe, com bloqueio por tentativas e hash fictício contra enumeração. Emite um JWT HS256 com `{ sub, tv }`, `iss` e `aud`, válido 1 h, num cookie HttpOnly.
2. **Validação por pedido** (`JwtStrategy.validate`): lê o utilizador, confirma que está activo e que `tv` coincide, e lê as permissões (perfil + individuais). Desactivar, sair ou mudar a palavra-passe corta o acesso no pedido seguinte.
3. **Ordem dos guards:** JWT → Permissões → Visibilidade (agente/gestor, que responde 404). O `RequestContext` (AsyncLocalStorage) guarda o id do pedido e o utilizador.
4. **Frontend:** o `AuthProvider` guarda o utilizador e as permissões em `localStorage` (`cobraqui.user`). O cookie é HttpOnly, e o Socket.IO autentica no handshake.

### Extensão proposta, mínima

- **Login:**
  - Depois de validar as credenciais, lê as pertenças activas em tenants com acesso permitido.
  - Com uma só pertença, emite o token directamente.
  - Com várias, devolve a lista e um token de selecção de 5 minutos, que só serve para `POST /auth/select-tenant`.
  - Com nenhuma, recusa com a mesma mensagem genérica.
  - Nunca escolhe um tenant ao acaso.
- **JWT:** `{ sub, tid, mid, tv }`, mais `iss`, `aud`, `iat` e `exp`.
  - **Não incluo o perfil nem as permissões no token.** Continuam a ser lidas da base de dados em cada pedido. É isso que faz uma mudança de perfil ou uma revogação valer logo, sem esperar pela expiração.
- **Validação por pedido:** uma só consulta junta utilizador + pertença + tenant + perfil e verifica:
  - utilizador activo e `tv` igual;
  - pertença activa;
  - estado do tenant;
  - mais as permissões.

  É o mesmo número de consultas de hoje. Uma pertença revogada, um tenant suspenso ou um perfil alterado valem no pedido seguinte.
- **Contexto de tenant:** estende o `RequestContext` existente com `tenantId` e `membershipId`.
  - `TenantContext.require()` lança erro se faltar.
  - `TenantContext.run(tenantId, fn)` serve os jobs e a fila de envio.
  - Não muda as assinaturas dos serviços. O AsyncLocalStorage já está provado no projecto.
- **Troca de tenant:** `POST /auth/switch-tenant { tenantId }`.
  1. Valida a pertença, o estado da pertença e o estado do tenant.
  2. Emite um novo cookie, que substitui o anterior.
  3. O frontend apaga `cobraqui.user` e recarrega a página inteira, para não sobrar nenhum dado em memória do tenant anterior.
  4. O Socket.IO volta a ligar com a sala `t{tenant}:u{user}`.
- **Papéis:**
  - **Super-admin da plataforma** = `users.is_platform_admin` + permissões `PLATFORM`.
  - **Dono** = `tenant_memberships.is_owner` (não pode ser removido; transfere-se).
  - **Administrador, Gestor e Agente** = os perfis do tenant (o RBAC actual, sem mudança de conceito).
  - **O perfil global `super-admin` de hoje desaparece.** Passa a ser o perfil Administrador de cada tenant.
  - **O administrador da plataforma não tem acesso automático aos dados dos tenants.**
- **Utilizadores:** criar um utilizador num tenant com um email que já existe acrescenta uma pertença (convite), em vez de duplicar a conta.

---

## 4. Isolamento: duas camadas

### Camada 1, aplicação (primária)

- **Contexto obrigatório:** o guard JWT põe o tenant no contexto; uma operação de tenant sem contexto falha.
- **`CriteriaCompiler` (13 ficheiros):** o predicado `tenant_id = :tenant` passa a ser a base de todas as consultas, mesmo sem nenhum critério. É a correcção da aula 02, aplicada à partida.
- **Inserções:** o `tenant_id` vem do contexto, através do valor por omissão da coluna, que lê o mesmo contexto. Nunca vem do pedido.
- **Ligações entre registos:** validadas pelas chaves compostas, que recusam ligar a um registo de outro tenant.
- **Objectos:** o `VisibilityGuard` e a regra "não encontrado = 404" mantêm-se.

### Camada 2, base de dados (garantia)

- **Dois papéis novos:**
  - `cobraqui_app`, usado pela API: `NOSUPERUSER NOBYPASSRLS`, sem ser dono das tabelas.
  - `cobraqui_platform`, `BYPASSRLS`, usado só pelo módulo da plataforma e pela eliminação definitiva.

  As migrações correm com o dono, `cobraqui_owner`.
- **RLS `ENABLE` + `FORCE`** em todas as tabelas TO e TD, com a política da secção 2.
- **Como o tenant chega à base de dados.** O pedido pede "configuração com âmbito de transacção". Avaliei duas formas:
  - **(a) Recomendada: escrever o tenant em cada ligação requisitada ao pool.** Em cada ligação que a API pede ao pool, corre-se primeiro `set_config('app.tenant_id', <tenant ou vazio>, false)`, num único ponto do driver.
    - **Porque é segura:** o valor é sempre sobrescrito ao requisitar a ligação, e nunca "limpo ao devolver". Uma ligação reutilizada não pode trazer o tenant anterior: ou recebe o tenant do pedido actual, ou recebe vazio, e vazio dá 0 linhas (verificação 3).
    - **O que cobre:** consultas soltas, transacções, locks e as 296 consultas manuais, sem as alterar.
  - **(b) Alternativa: abrir uma transacção em cada acesso** e usar `set_config(…, true)` (verificação 8).
    - **Obriga a mexer** nas 53 classes com acesso à base de dados e nas 66 utilizações directas do `DataSource`.
    - **Muda a semântica do `UnitOfWork`**, que hoje participa numa transacção já aberta.

  A opção (a) altera a camada do driver: é uma **alteração estrutural que precisa da tua aprovação.**
- **Predicado explícito nas 296 consultas manuais, ou só RLS?** Recomendo predicado explícito em todos os pontos centrais (construtor de critérios, jobs, agregações, relatórios e exportações) e RLS como garantia nas restantes. Cada consulta manual é revista de qualquer forma, por causa das chaves compostas e dos índices. A bateria da secção 8 testa todas as tabelas com dois tenants.

### Outros pontos de saída de dados

| Ponto | Hoje | Proposta |
|---|---|---|
| Jobs (7) | Correm sobre toda a base, cada passo numa transacção longa | Para cada tenant em estado TESTE ou ACTIVO, um job corre em `TenantContext.run` com o lock `job:{nome}:{tenant}` e fica registado em `job_runs`. Várias réplicas repartem os tenants (`SKIP LOCKED`). Transacções curtas por tenant. |
| Fila de envio | Sem tenant | `tenant_id` gravado ao enfileirar, a partir do contexto; o handler corre no contexto desse tenant |
| Integração ERP | Uma por instalação | Uma por tenant, com o lease e o cursor por tenant |
| Ficheiros (12 serviços) | `uploads/<pasta>/…` | `uploads/<tenant>/<pasta>/…`. Ao ler, confirma-se que o caminho começa pelo tenant do contexto. Os ficheiros actuais vão para `1/`. |
| Socket.IO | Sala `user-{id}` | Sala `t{tenant}:u{user}`; o tenant vem do JWT do handshake |
| Logs | id do pedido, utilizador | + `tenantId`; dados pessoais continuam mascarados |
| PDFs e exportações | Consultas dos repositórios | Herdam o isolamento; o cabeçalho passa a mostrar o nome da empresa (tenant) |
| Caches | Nenhuma no servidor; `localStorage` no browser | O browser limpa tudo ao trocar de tenant |

---

## 5. Desempenho

- **Índices:** todos os índices existentes passam a começar por `tenant_id` (por exemplo `ix_invoices_state_due` → `(tenant_id, invoice_state_id, due_date)`). A verificação 9 mostra o planeador a usá-los com a política activa. Os índices parciais mantêm a condição.
- **Política RLS:** chama `app_tenant_id()`, uma função `STABLE`, avaliada uma vez por consulta e não por linha.
- **Contenção entre tenants:** o `statement_timeout` de 30 s já existe. Os jobs passam a correr por tenant, por isso um tenant grande não bloqueia os outros.
- **Particionamento por tenant:** não proponho agora. Só se justifica com centenas de milhões de linhas, e a coluna `tenant_id` já o deixa possível.
- **Pool de ligações:** cada requisição ao pool ganha uma ida à base de dados, por causa do `set_config`. É um custo pequeno, mas medível; mede-se na fase 4.

---

## 6. Ciclo de vida do tenant

### 6.1 Estados e transições

```
PENDING ─► TRIAL ─► ACTIVE ◄──────────────┐
   │         │  └─► EXPIRED ─► ACTIVE      │
   │         ├─► SUSPENDED ─► (volta ao estado anterior)
   │         └─► DEACTIVATED ─► ACTIVE
   └─► DELETED            EXPIRED / DEACTIVATED ─► DELETION_PENDING ─► DELETED
                                         (cancelável) ─► estado anterior
```

| Estado | Acesso | Jobs e emails |
|---|---|---|
| PENDING | Nenhum (configuração inicial) | Não |
| TRIAL / ACTIVE | Total | Sim |
| EXPIRED | **Proposta:** só leitura e exportação | Não |
| SUSPENDED | Bloqueado, com mensagem ao entrar | Não |
| DEACTIVATED | Bloqueado | Não |
| DELETION_PENDING | Bloqueado; a plataforma pode cancelar | Não |
| DELETED | Não existe | — |

A leitura e exportação no estado EXPIRED deixa o cliente levar os seus dados (portabilidade, Lei 22/11) sem continuar a cobrar.

O estado é verificado na mesma consulta da validação por pedido, sem custo extra. Cada mudança fica registada em `tenant_status_history`, com motivo e responsável.

### 6.2 Criação, numa só transacção

Feita com o papel da plataforma e o contexto já definido para o tenant novo:

1. **Tenant:** a linha do tenant.
2. **Dono:** o utilizador dono (novo, ou um já existente através de uma pertença) e a sua pertença.
3. **Perfis:** os perfis de sistema e as suas permissões, copiados do modelo.
4. **Catálogos iniciais:** tipos de devedor, tipos de contacto, categorias e métodos de pagamento.
5. **Régua master:** a régua master por omissão, com os lembretes desligados.
6. **Integração:** a configuração da integração em rascunho.

Se algum passo falhar, não fica nada a meio.

### 6.3 Período de teste

- **Datas:** `trial_start_at` e `trial_end_at`, em UTC.
- **Duração:** por omissão vem do plano, nunca fixa em 30 dias.
- **Job diário `tenants.lifecycle`:** passa a EXPIRED os testes que acabaram, sem repetir se correr duas vezes, e avisa o dono e os administradores a 7, 3 e 1 dia(s) do fim.
- **Plataforma:** pode prolongar o teste ou converter em assinatura paga.

### 6.4 Suspensão e reactivação

A suspensão guarda o motivo, quem e quando, e bloqueia logo, no pedido seguinte. A reactivação devolve o estado anterior sem mexer nos dados.

### 6.5 Eliminação controlada

1. **Pedido:** fica registado quem pediu, o motivo e a data. O tenant passa a DELETION_PENDING.
2. **Retenção:** um período configurável, durante o qual o pedido se pode cancelar e a exportação final fica disponível.
3. **Eliminação definitiva, por job:**
   - corre tabela a tabela, por ordem de dependência, em lotes e de forma retomável (`tenant_purge_progress`);
   - apaga os ficheiros de `uploads/<tenant>/`;
   - os triggers de imutabilidade só deixam apagar quando o papel da plataforma marcou aquele tenant para eliminação.
4. **O que fica:** só o histórico da plataforma (`tenant_status_history`), sem dados pessoais. Apagar um tenant nunca toca noutro: o RLS e o filtro por tenant aplicam-se também aqui.

**Para o jurista:** registos contabilísticos (pagamentos, acertos com credores) podem ter um prazo legal de conservação que colide com a eliminação. É preciso definir esse prazo e se a Cobraqui os guarda ou entrega ao cliente antes de apagar (ver `PROTECCAO-DADOS.md`).

---

## 7. Frontend, dentro da estrutura actual

- **`/select-tenant`** (no grupo `(auth)`): aparece só quando há mais de uma empresa.
- **Barra superior:** mostra o nome da empresa, e o seletor só quando há mais de uma.
- **Troca de empresa:** chama a API, apaga `cobraqui.user` e recarrega a página inteira.
- **Avisos:** dias de teste restantes (dono e administradores) e estado EXPIRED ("só leitura").
- **Utilizadores:** criar com um email já existente mostra "convidar para esta empresa".
- **Área da plataforma `/platform/tenants`:** lista, ficha, mudanças de estado, prolongar teste e histórico. Visível só para `is_platform_admin`, com os componentes que já existem (DataTable, Drawer, Badge).
- **Moedas:** o ecrã passa para a área da plataforma.

---

## 8. Testes de segurança

1. **Guarda de cobertura:** um registo em código classifica cada tabela. Um teste lê `information_schema` e falha se:
   - aparecer uma tabela sem classificação;
   - uma tabela TO ou TD não tiver `tenant_id NOT NULL`, RLS activo e forçado, e a política.

   Uma tabela nova esquecida parte o CI.
2. **RLS, para todas as tabelas TO e TD:** a partir do registo, o tenant A não vê, não altera, não apaga e não insere dados do tenant B, e sem contexto vê 0 linhas.
3. **Chaves compostas:** para cada uma, ligar a um registo de outro tenant falha.
4. **API:** para cada rota com `:id` (gerado a partir do inventário de rotas), o token do tenant A com um id do tenant B devolve 404.
5. **Pool:** com 1 ligação e pedidos alternados de dois tenants, o tenant nunca passa de um pedido para o outro.
6. **Autenticação:**
   - login com uma e com várias empresas;
   - troca para um tenant sem pertença dá 403;
   - pertença revogada ou tenant suspenso cortam o acesso no pedido seguinte;
   - EXPIRED recusa escritas.
7. **Jobs e fila de envio:** dois tenants, resultados separados; um tenant suspenso é ignorado.
8. **Ficheiros:** um caminho de outro tenant dá 404.
9. **Plataforma:** um utilizador de tenant não chega a `/platform`; o administrador da plataforma não lê dados de um tenant sem pertença.

Estes testes precisam de PostgreSQL real (Testcontainers ou o `docker-compose`), não de mocks.

---

## 9. Fases

| Fase | Conteúdo | Critério para avançar |
|---|---|---|
| 0 | Papéis da base de dados (owner/app/platform), registo de classificação e teste de cobertura, `TenantContext` | A API corre com `cobraqui_app` sem regressões; o teste de cobertura lista as 54 tabelas |
| 1 | `tenants`, `tenant_memberships`, planos; a instalação actual passa a tenant 1; os utilizadores ganham pertenças | Login igual ao de hoje para todos os utilizadores existentes |
| 2 | `tenant_id` em todas as tabelas: valor 1 por lotes, `NOT NULL`, chaves compostas (`NOT VALID` e depois `VALIDATE`, para evitar locks longos), únicos e índices por tenant | Todas as restrições validadas; consultas principais com o mesmo plano |
| 3 | Aplicação: JWT, login, selecção e troca de tenant, `CriteriaCompiler`, revisão das 296 consultas, jobs por tenant + `job_runs`, fila de envio, ficheiros, Socket.IO, configuração por tenant (régua master, integração, moeda) | Testes 4, 6, 7 e 8 verdes |
| 4 | RLS `ENABLE` + `FORCE`, tenant em cada ligação, papel da plataforma | Testes 1, 2, 3 e 5 verdes; tempos medidos |
| 5 | Ciclo de vida: estados, teste, avisos, suspensão, eliminação definitiva; API e ecrãs da plataforma | Teste 9 verde; eliminação ensaiada num tenant de teste |
| 6 | Frontend: selecção e troca de empresa, avisos, convites | Percorrido no browser com 2 tenants |

**Recuo:** o RLS pode desligar-se tabela a tabela (`DISABLE ROW LEVEL SECURITY`) em emergência, e há uma variável para o desligar na aplicação. As fases 1 e 2 não mudam o comportamento visível.

---

## 10. Decisões aprovadas

| # | Tema | Decisão |
|---|---|---|
| 1 | Várias empresas por utilizador | Caso raro: **não se trata agora**. Cada utilizador pertence a uma só empresa (`users.tenant_id`). A tabela `tenant_memberships` fica para quando houver necessidade real. |
| 2 | Como o tenant chega à base de dados | O backend valida o JWT e determina o `tenantId`. Ao iniciar uma transacção, a API define o tenant nessa transacção (`set_config('app.tenant_id', …, true)`). O PostgreSQL usa esse valor nas políticas RLS e as consultas ficam limitadas aos dados do tenant autorizado. O valor morre com a transacção e não passa para o pedido seguinte que reutilize a ligação. |
| 3 | Empresa com o período expirado | **Bloqueio total, com a mensagem do porquê.** Vale também para suspensa, desactivada e em eliminação. |
| 4 | Unicidade | Nome, email, NIF e telefone do devedor (e os outros únicos de negócio) são **únicos dentro de cada empresa**; podem repetir-se entre empresas. |
| 5 | Eliminação definitiva | **Nota em aberto, a analisar depois:** período de retenção e que registos financeiros (pagamentos, recibos, auditoria) a lei obriga a conservar depois de a empresa sair. Até lá não existe eliminação definitiva; uma empresa só pode ser desactivada. Ver também `docs/PROTECCAO-DADOS.md`. |

Decisões técnicas tomadas por omissão, dentro da proposta: identificador interno `int` (`tenants.id`); moedas, estados de factura e de processo, permissões e a fila de envio são globais; tipos de devedor, categorias, tipos de contacto e papéis são por empresa; sem subdomínio por empresa (o tenant vem do utilizador e não do endereço); sem cobrança automática de assinaturas nesta fase; a instalação actual passa a tenant 1 com o nome de `DEFAULT_TENANT_NAME`.

---

## 11. Limites desta análise

- **Pedido incompleto:** o anexo chegou cortado na secção 8.2 (índices). O que vem depois foi coberto com boas práticas; se havia mais secções (entregáveis, testes, frontend), é preciso reenviar.
- **Sem números reais:** não medi tempos com dados reais nem com a carga de produção.
- **Consultas manuais por rever:** as 296 consultas ainda não foram revistas uma a uma. O número vem de uma contagem, e a revisão faz parte da fase 3.

---

## 12. O que está implementado

**Base de dados** (migrações `1794500000000-TenancyFoundation`, `1794500001000-TenancyRls`, `1794500002000-TenancyJobs`):
- `tenants` e `tenant_status_history`; a instalação actual é o tenant 1.
- `tenant_id` nas 46 tabelas de empresa, `NOT NULL` (excepto `audit_logs`, onde eventos de plataforma ficam sem empresa) e `DEFAULT app_tenant_id()`: sem tenant no contexto, um `INSERT` falha em vez de gravar no sítio errado.
- Chaves estrangeiras compostas `(tenant_id, x_id) → pai(tenant_id, id)`: uma chave simples deixaria ligar um registo a um devedor de outra empresa, porque o PostgreSQL verifica as chaves estrangeiras sem RLS.
- Únicos e índices refeitos por empresa; as linhas únicas de configuração (régua master, integração) passam a uma por empresa.
- RLS `ENABLE` + `FORCE` com a política `tenant_id = app_tenant_id()` em todas as tabelas de empresa.
- Funções `SECURITY DEFINER` para o que tem de ver todas as empresas sem abrir o RLS: `auth_find_login(email)` (login e recuperação de palavra-passe), `operational_tenant_ids()` e `all_tenant_ids()` (jobs).
- Papel `cobraqui_app` sem superutilizador nem `BYPASSRLS` para a API (`scripts/tenancy/db-roles.sql`); migrações e seeds correm com o dono (`DB_MIGRATION_USER`).

**API:**
- O JWT leva `tid`. A estratégia JWT exige-o, carrega o estado da empresa e bloqueia com 403 `TENANT_BLOCKED` e o motivo quando a empresa não está operacional. O login faz o mesmo antes de emitir o token.
- Um interceptor global abre uma transacção por pedido HTTP e define o tenant nela; repositórios, consultas manuais, unidade de trabalho e locks consultivos usam a mesma transacção.
- As rotas longas de integração (`POST /integration/test` e `/integration/runs`) não ficam numa transacção única: cada passo abre a sua, com o tenant.
- Jobs agendados correm empresa a empresa (só as operacionais), cada uma no seu contexto e com o seu lock; a sincronização ERP também.
- A fila de envio grava o tenant de cada mensagem e processa-a no contexto dessa empresa; o painel da fila só mostra as mensagens da empresa.
- O catálogo de permissões é sincronizado em todas as empresas no arranque.
- No arranque, a API regista se o papel respeita o RLS e recusa arrancar com várias empresas e um papel que o ignora (salvo `TENANCY_ALLOW_BYPASS=true`).
- Correcções encontradas pelo caminho: listagem de agentes de um gestor dava 500; o resumo de dívida devolvia 200 para um devedor inexistente (agora 404).

**Frontend:** um 403 `TENANT_BLOCKED` fora do login termina a sessão e mostra o motivo no ecrã de entrada.

**Seeds e ferramentas:** `npm run seed` e `npm run seed:demo` aceitam `--tenant <id>` (ou `SEED_TENANT_ID`, por omissão 1). `npm run tenancy:check` verifica a cobertura em modo só leitura; `npm run tenancy:check -- --isolation` cria uma 2.ª empresa numa base de teste (`TENANCY_TEST_DB=<nome>_test`) e tenta ler e escrever entre empresas.

**Verificação feita** (PostgreSQL 16, API a correr como `cobraqui_app`, duas empresas):
- 69 rotas percorridas em cada empresa, sem erros.
- 24 verificações de isolamento pela API: listas limitadas à empresa, ids de outra empresa dão 404, escritas ficam na própria empresa, o mesmo nome de devedor é aceite em empresas diferentes e recusado (409) na mesma, empresa suspensa recebe 403 com o motivo no pedido seguinte e no login sem afectar a outra, reactivação repõe o acesso.
- Jobs a cada 5 segundos durante 30 segundos: todos correram por empresa, 0 erros, e processos, atribuições, notificações e mensagens ficaram na empresa certa.
- Instalação de raiz: 24 migrações, papéis, `seed`, `seed:demo` e `tenancy:check` (nos dois modos) sem falhas.
- No projecto: `tsc` limpo na API e no frontend, 201 testes unitários verdes, build OK.

### Como activar numa base existente

1. Cópia de segurança da base.
2. Criar o papel da API, como `postgres`:
   `psql -U postgres -d cobra_aqui -v app_password="'<palavra-passe>'" -f scripts/tenancy/db-roles.sql`
3. No `.env`: `DB_USER=cobraqui_app`, `DB_PASSWORD=<palavra-passe>`, `DB_MIGRATION_USER=postgres`, `DB_MIGRATION_PASSWORD=<…>`, `DEFAULT_TENANT_NAME=<nome da empresa actual>`.
4. `npm run migration:run`.
5. Reiniciar a API e confirmar no log que o papel respeita o RLS.
6. `npm run tenancy:check`.
7. Todos os utilizadores voltam a entrar: os tokens antigos não têm `tid` e deixam de ser aceites.

**Recuo:** as migrações de tenancy não têm `down()` automático (desfazer chaves compostas com dados é arriscado); o recuo é a cópia de segurança do passo 1.

---

## 13. O que falta

- **Eliminação definitiva e exportação dos dados da empresa:** dependem da nota da decisão 5 (retenção legal). Até lá uma empresa só se desactiva.
- **Limites por plano** (utilizadores, devedores) e página "A minha empresa" para o administrador do cliente.
- **Desempenho com muitas empresas:** medir com dados reais.
- **Cobrança automática de assinaturas:** nesta fase os pagamentos registam-se à mão na plataforma.
- **Várias empresas por utilizador:** só se o caso deixar de ser raro.
- **Menor:** com os jobs a correr a intervalos muito curtos (testes), o resumo diário pode sair duas vezes; no horário diário normal não acontece.

---

## 14. Gestão das empresas (área da plataforma)

### Decisões (12/11/2026)

| Tema | Decisão |
|---|---|
| Quem gere as empresas | **Contas da plataforma separadas** (`platform_admins`), com login próprio em `/plataforma`. Um utilizador de uma empresa nunca ganha acesso à plataforma e uma conta da plataforma não entra nos dados de cobrança. A primeira conta cria-se por comando (`npm run platform:admin`). |
| Assinatura | **Paga até uma data** (`paid_until`). Antes do fim os administradores são avisados; no fim a empresa passa a EXPIRED sozinha e fica bloqueada até a plataforma registar o pagamento. Sem cobrança automática nesta fase. |
| Avisos de fim | **Administradores da empresa** (perfil super-admin): notificação no sino e email a 7, 3 e 1 dia(s) do fim (`TENANT_NOTICE_DAYS`), e uma faixa no topo nos últimos 7 dias. A equipa Cobraqui vê "Terminam em 7 dias" no painel. |

### Papéis da equipa Cobraqui

| Papel | Pode |
|---|---|
| OWNER | Tudo, incluindo gerir a equipa da plataforma. Nunca fica sem nenhum OWNER activo. |
| ADMIN | Criar empresas, dar/prolongar teste, registar pagamentos, suspender, reactivar, desactivar, reenviar convites. |
| VIEWER | Só consultar (suporte, finanças). |

### Estados e acções

```
PENDING ──teste──► TRIAL ──fim──► EXPIRED ──pagamento──► ACTIVE ──fim──► EXPIRED
   │                 └──pagamento──────────────────────────┘
   └─ suspender (PENDING, TRIAL, ACTIVE, EXPIRED) ──► SUSPENDED ──reactivar──► estado anterior, recalculado
   └─ desactivar (todos menos eliminação) ──────────► DEACTIVATED ─reactivar──► estado anterior, recalculado
```

- **Suspender** (temporário: falta de pagamento, abuso) e **desactivar** (fim da relação) exigem motivo; a empresa vê o motivo ao entrar. Nenhum apaga dados.
- **Fim do teste ou da assinatura** é automático (EXPIRED) e nunca se confunde com uma suspensão manual. O acesso fica bloqueado logo no fim, mesmo antes do job mudar o estado.
- **Reactivar** devolve o estado anterior; se o teste ou a assinatura terminou entretanto, fica EXPIRED.
- **Renovar** uma assinatura em curso começa no fim da actual (o cliente não perde dias).
- Cada mudança fica em `tenant_status_history` (de, para, motivo, quem, quando) e cada acção da equipa em `platform_audit_logs` (quem, o quê, empresa, IP, pedido).

### Criação de uma empresa

Numa só transacção, com o papel da plataforma: linha da empresa e histórico, pagamento (se já paga), perfis com as permissões do catálogo, tipos de devedor, categorias, tipos de contacto, métodos de pagamento, régua master (lembretes desligados), integração em rascunho e o primeiro administrador. Se algum passo falhar não fica nada a meio (verificado: nome repetido e email de administrador já usado noutra empresa não deixam nenhuma linha).

O administrador recebe por email um **convite** para definir a palavra-passe (o mesmo mecanismo da recuperação, válido `PLATFORM_INVITE_TTL_HOURS`). Ninguém na plataforma fica a saber a palavra-passe; em produção o link só segue por email (fora de produção aparece também no ecrã, para testes). O convite pode reenviar-se no detalhe da empresa.

### Base de dados

- Migração `1794500003000-TenantLifecycle`: `platform_admins`, `tenant_subscription_periods`, `tenant_lifecycle_notices` (garante que cada aviso sai uma vez), `platform_audit_logs`, colunas novas em `tenants` (plano, pago até, contactos, notas, dono, quem criou/mudou), funções `platform_tenant_usage()` (só contagens) e `platform_tenant_admins(id)`, e `operational_tenant_ids()` passa a parar as empresas com a assinatura terminada.
- Papel **`cobraqui_platform`** (segunda ligação da API, `DB_PLATFORM_USER`): vê todas as linhas de `tenants` e do histórico (política `platform_access`); nas tabelas das empresas só pode ler e inserir a configuração inicial e continua sujeito ao RLS; não tem acesso a devedores, facturas, processos, pagamentos nem contactos.
- Papel **`cobraqui_app`** (API das empresas): deixa de poder alterar `tenants` e não vê as tabelas da plataforma. O `tenancy:check` verifica as duas coisas.

### Job `tenants.lifecycle`

De hora a hora (`CRON_TENANT_LIFECYCLE`), com lock global e idempotente: passa a EXPIRED os testes e assinaturas terminados (histórico "Fim do período de teste" / "Fim da assinatura", registo automático) e envia os avisos devidos. Cada aviso é reservado antes de sair; se o envio falhar a reserva é desfeita e tenta-se na hora seguinte.

### API e ecrãs

- API em `/api/platform/*`: `auth` (login, me, logout, password), `tenants` (lista com filtros e utilização, resumo, detalhe, histórico, criar, editar, `trial`, `subscription`, `suspend`, `reactivate`, `deactivate`, `invite`) e `admins` (equipa). Sessão em cookie HttpOnly próprio (`cobraqui_platform_token`, SameSite strict), segredo/destinatário próprios: um token de empresa não serve na plataforma e vice-versa. Bloqueio de login após falhas, como nas empresas.
- Frontend em `/plataforma`: login, lista de empresas (cartões por estado, filtros, pesquisa), nova empresa, detalhe (acesso e assinatura, pagamentos, utilização, administradores com reenvio de convite, histórico) e equipa.
- Do lado das empresas: nome da empresa na barra do topo e faixa de aviso para os administradores nos últimos 7 dias; `/reset-password?token=…` passa a funcionar (redirecciona para `/reset-password/<token>`).

### Verificação feita (PostgreSQL 16, API com cobraqui_app + cobraqui_platform)

- 58 verificações ponta a ponta: login e papéis da plataforma, separação das sessões, criação completa (perfis, permissões, catálogos, régua, integração, administrador, convite cifrado na fila), falhas sem nada a meio, convite → palavra-passe → login do administrador, prolongar teste, converter em assinatura, renovação inválida recusada, suspender (bloqueio imediato com motivo), reactivar, desactivar, VIEWER sem poder alterar, desactivação de conta corta a sessão logo, e as permissões dos dois papéis na base.
- Job a cada 5 s: teste e assinatura terminados → EXPIRED com histórico; avisos de 3 e 7 dias com notificação e email aos administradores, sem repetição nas execuções seguintes; empresas expiradas deixam de correr os jobs de cobrança.
- `tsc` limpo na API e no frontend, 211 testes unitários verdes, build da API OK.

### Como activar

1. Cópia de segurança da base.
2. `npm run migration:run`.
3. Correr de novo o script dos papéis, agora também com a palavra-passe da plataforma:
   `psql -U postgres -d cobra_aqui -v app_password="'…'" -v platform_password="'…'" -f scripts/tenancy/db-roles.sql`
4. No `.env`: `DB_PLATFORM_USER=cobraqui_platform`, `DB_PLATFORM_PASSWORD=…` (e, opcional, `PLATFORM_JWT_SECRET`, `PLATFORM_DEFAULT_TRIAL_DAYS`, `TENANT_NOTICE_DAYS`). Confirmar que `LINK_FORGET_PASSWORD` aponta para o frontend (`…/reset-password?token=` ou `…/reset-password/`).
5. Primeira conta da equipa: `npm run platform:admin -- --email voce@cobraqui.ao --name "Nome"` (mostra a palavra-passe uma vez).
6. Reiniciar a API (o log diz "Área da plataforma ligada como cobraqui_platform") e correr `npm run tenancy:check`.
7. Entrar em `/plataforma/login`. A empresa actual (tenant 1) aparece activa e sem data de fim; pode registar-lhe um plano e "pago até" quando quiser.

---

## 15. Ficheiros por empresa

- **Gravação:** cada ficheiro (comprovativos de pagamento e de acertos, facturas, logótipos, importações e relatórios de erros) fica em `uploads/t<empresa>/<pasta>/<uuid>.<ext>`, sempre na empresa do pedido. Sem empresa no contexto o ficheiro não é gravado.
- **Leitura:** com uma empresa no contexto só se abrem caminhos dela; um caminho de outra empresa responde "não encontrado" (e fica um aviso no log). Isto protege mesmo que uma linha da base apontasse para o ficheiro errado.
- **Relatórios de erros pedidos só pelo nome** (`/file/import-errors/<uuid>.xlsx`, a rota mais exposta): procura-se na pasta da empresa de quem pede.
- **Ficheiros antigos** (sem prefixo, de antes do multi-empresa) contam como da empresa 1 até serem migrados.
- **Migração:** `npm run files:by-tenant` mostra o que faria; `npm run files:by-tenant -- --apply` move cada ficheiro para a pasta da empresa da linha que o referencia e actualiza o caminho (ficheiro a ficheiro; se a actualização falhar, o ficheiro volta ao sítio). Pode repetir-se. Os ficheiros antigos sem nenhuma linha a apontar para eles ficam onde estão e são contados no fim.
- **Verificado:** 7 testes unitários do armazenamento e 19 verificações pela API (gravação em `t1/` e `t77/`, leitura cruzada recusada, relatório pelo nome, ficheiros antigos, simulação, migração e repetição).

### Criação de utilizadores (correcção)

A criação de utilizadores gravava um texto fixo em vez do hash e escrevia a senha temporária no log. Agora a senha gerada é guardada com bcrypt e não vai para o log; fora de produção (`NODE_ENV` diferente de `production`) a API devolve-a também na resposta, para testar sem servidor de email, e o ecrã de utilizadores mostra-a (criação e "Repor palavra-passe"). Em produção só segue por email.

---

## 16. Testes de isolamento, tempo real e segurança da plataforma

### Testes automáticos de isolamento (`npm run test:tenancy`)

Correm a API real (o `AppModule`) contra uma base de **teste**, com os papéis de produção (`cobraqui_app` e `cobraqui_platform`), e falham se uma alteração futura abrir uma fuga entre empresas. Verificam:

- papéis: a API não ignora o RLS, não lê as tabelas da plataforma, não altera empresas; sem empresa no contexto não vê nem grava nada;
- criação de duas empresas pela plataforma, convite, palavra-passe e login dos administradores; configuração inicial completa;
- empresa repetida e email de administrador já usado noutra empresa recusados sem deixar nada a meio;
- os mesmos nome, NIF, email e telefone aceites em empresas diferentes e recusados (409) na mesma;
- listas só com os dados da empresa; ids de outra empresa dão 404 (resumo de dívida, desactivar, logótipo); ligar um devedor a um credor de outra empresa falha;
- ficheiros na pasta da empresa; relatório de erros pedido pelo nome só abre na empresa dele; mesmo uma linha errada a apontar para um ficheiro de outra empresa não o deixa sair;
- sessões da plataforma e das empresas separadas;
- suspensão: bloqueio no pedido seguinte, ligação em tempo real fechada com a razão, ligação nova recusada, a outra empresa continua, reactivação devolve o acesso;
- fim do teste: bloqueio antes do job, o job marca EXPIRED, o pagamento devolve o acesso;
- plataforma: login com 2FA, código repetido recusado, código de recuperação de uso único, recuperação da palavra-passe por link de uso único que termina as sessões abertas.

Também se confirmou que os testes apanham regressões: desligar a verificação de empresa nos ficheiros, ou ligar a API como `postgres`, faz falhar os testes correspondentes.

**Preparar uma vez** (a base tem de terminar em `_test`; o script nunca toca noutra):

```
createdb -h localhost -p 5433 -U postgres cobra_aqui_test
DB_DATABASE=cobra_aqui_test npm run migration:run
psql -h localhost -p 5433 -U postgres -d cobra_aqui_test -v app_password="'…'" -v platform_password="'…'" -f scripts/tenancy/db-roles.sql
```

**Correr** (as migrações em falta correm sozinhas; cada execução cria empresas novas, pode repetir-se):

```
TENANCY_TEST_DB=cobra_aqui_test npm run test:tenancy
```

Sem `TENANCY_TEST_DB` os testes são ignorados (não falham). Num servidor de integração contínua: um PostgreSQL de serviço, os três comandos de preparação e este.

### Tempo real

- A ligação Socket.IO é autenticada **no handshake**, antes de ser aceite, com as mesmas regras das rotas HTTP: token com empresa, utilizador activo com a mesma versão de token, empresa operacional. Uma sessão de uma empresa sem acesso nunca chega a ligar-se e recebe a razão.
- Cada ligação fica também na sala da empresa. Ao **suspender, desactivar** ou quando o **job expira** uma empresa, a API fecha logo as ligações dela e o ecrã termina a sessão e mostra a razão no login.
- De minuto a minuto a API revê as empresas com ligações abertas (cobre o fim do teste/assinatura e várias instâncias da API).

### Segurança das contas da plataforma

- **Verificação em dois passos (TOTP)**: compatível com Google Authenticator, Microsoft Authenticator, 1Password e Authy. Activa-se em `/plataforma/seguranca` (chave para introduzir na aplicação, ou ligação `otpauth://` no telemóvel; o código do QR não foi incluído porque não há biblioteca instalada). A chave fica cifrada (AES-256-GCM, mesma chave da fila de envio); o mesmo código não serve duas vezes; 10 códigos de recuperação de uso único (só o hash é guardado). Um Dono pode repor a 2FA de outra conta (telemóvel perdido).
- **2FA obrigatória**: `PLATFORM_REQUIRE_2FA=true` (recomendado em produção). Uma conta sem 2FA só pode activá-la, ver a sessão e sair.
- **Recuperar a palavra-passe** em `/plataforma/recuperar`: link por email válido 30 minutos e uma vez; a resposta não revela se a conta existe; repor termina as sessões abertas e não desliga a 2FA. Fora de produção o link aparece também no ecrã.
- Migração `1794500004000-PlatformSecurity`: colunas de 2FA em `platform_admins` e tabela `platform_password_resets` (só da plataforma).

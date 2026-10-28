"""Gera tenancy-foundation.sql e tenancy-rls.sql a partir do catálogo de uma base com todas as migrações aplicadas."""
import json, re, subprocess, sys

DB = sys.argv[1]; OUT = sys.argv[2]
def q(sql):
    r = subprocess.run(['psql','-h','/tmp','-p','5544','-U','postgres','-d',DB,'-At','-c',sql], capture_output=True, text=True, check=True)
    return [l for l in r.stdout.splitlines() if l]
def qj(sql): return json.loads(''.join(q(f"SELECT coalesce(json_agg(x),'[]') FROM ({sql}) x")))

GLOBAL = {'permissions','invoice_states','process_states','currencies','login_attempts','inbox_messages','outbox_messages','password_reset_tokens'}
NULLABLE_TENANT = {'audit_logs'}           # eventos da plataforma ficam sem tenant
KEEP_GLOBAL_UNIQUE = {'ux_users_email','ux_users_phone_number'}  # identidade: o login é por email
tables = q("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1")
TENANT = [t for t in tables if t not in GLOBAL]
assert len(tables) == 54, len(tables)

fks = qj("""SELECT c.conname, cl.relname AS tbl, pf.relname AS ref, a.attname AS col, ra.attname AS refcol, c.confdeltype AS del, a.attnotnull AS notnull
  FROM pg_constraint c JOIN pg_class cl ON cl.oid=c.conrelid JOIN pg_class pf ON pf.oid=c.confrelid
  JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
  JOIN pg_attribute ra ON ra.attrelid=c.confrelid AND ra.attnum=c.confkey[1]
  JOIN pg_namespace n ON n.oid=cl.relnamespace WHERE n.nspname='public' AND c.contype='f' ORDER BY cl.relname, c.conname""")
idx = qj("""SELECT ic.relname AS name, c.relname AS tbl, pg_get_indexdef(i.indexrelid) AS def, i.indisunique AS uniq, am.amname AS am,
  EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid=i.indexrelid AND k.contype IN ('u','p')) AS is_con, i.indisprimary AS pk
  FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_class c ON c.oid=i.indrelid JOIN pg_am am ON am.oid=ic.relam
  JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname, ic.relname""")

DEL = {'a':'NO ACTION','r':'RESTRICT','c':'CASCADE','n':'SET NULL','d':'SET DEFAULT'}
tenant_fks = [f for f in fks if f['tbl'] in TENANT and f['ref'] in TENANT]
parents = sorted({f['ref'] for f in tenant_fks})
out = []; w = out.append
w("-- GERADO por gen.py a partir do catálogo (54 tabelas). Rever com git diff, não editar à mão sem regenerar.")
w("""
-- ───────────── 1. empresas (tenants) e contexto ─────────────
CREATE TABLE IF NOT EXISTS tenants (
  id                    serial PRIMARY KEY,
  public_id             uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  name                  varchar(200) NOT NULL,
  legal_name            varchar(200),
  nif                   varchar(30),
  status                varchar(20) NOT NULL DEFAULT 'ACTIVE'
                        CHECK (status IN ('PENDING','TRIAL','ACTIVE','SUSPENDED','EXPIRED','DEACTIVATED','DELETION_PENDING','DELETED')),
  status_reason         text,
  status_changed_at     timestamptz,
  status_changed_by_id  int,
  trial_start_at        timestamptz,
  trial_end_at          timestamptz,
  activated_at          timestamptz,
  settings              jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_tenants_trial CHECK (trial_end_at IS NULL OR trial_start_at IS NULL OR trial_end_at > trial_start_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_tenants_name ON tenants (lower(name)) WHERE status <> 'DELETED';
CREATE TABLE IF NOT EXISTS tenant_status_history (
  id           bigserial PRIMARY KEY,
  tenant_id    int NOT NULL REFERENCES tenants(id),
  from_status  varchar(20),
  to_status    varchar(20) NOT NULL,
  reason       text,
  changed_by_id int,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_tenant_status_history_tenant ON tenant_status_history (tenant_id, created_at DESC);

-- a instalação actual passa a ser a empresa 1
INSERT INTO tenants (id, name, status, activated_at, settings)
VALUES (1, 'Empresa principal', 'ACTIVE', now(), '{"baseCurrency":"AOA"}'::jsonb)  -- nome e moeda: a migração actualiza com DEFAULT_TENANT_NAME / BASE_CURRENCY_CODE
ON CONFLICT (id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('tenants','id'), GREATEST((SELECT max(id) FROM tenants), 1));
INSERT INTO tenant_status_history (tenant_id, from_status, to_status, reason) VALUES (1, NULL, 'ACTIVE', 'Instalação existente convertida em empresa');

-- tenant da transacção corrente: definido pela API com set_config('app.tenant_id', …, true). Vazio → NULL → nenhum dado.
CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS int LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::int $$;



-- tokens de recuperação: guardam a empresa do utilizador (a tabela não tem RLS: é anterior ao login)
ALTER TABLE password_reset_tokens ADD COLUMN IF NOT EXISTS tenant_id int REFERENCES tenants(id);
UPDATE password_reset_tokens r SET tenant_id = 1 WHERE tenant_id IS NULL;
-- fila de envio: etiqueta de empresa (o despachante serve todas e corre cada mensagem no contexto da sua)
ALTER TABLE outbox_messages ADD COLUMN IF NOT EXISTS tenant_id int REFERENCES tenants(id);
UPDATE outbox_messages SET tenant_id = 1 WHERE tenant_id IS NULL;
CREATE INDEX IF NOT EXISTS ix_outbox_tenant ON outbox_messages (tenant_id, created_at DESC);
""")

w("-- ───────────── 2. coluna tenant_id (dados actuais → empresa 1; ADD COLUMN com valor constante não reescreve a tabela) ─────────────")
for t in TENANT:
    nn = '' if t in NULLABLE_TENANT else ' NOT NULL'
    w(f"ALTER TABLE {t} ADD COLUMN IF NOT EXISTS tenant_id int{nn} DEFAULT 1 CONSTRAINT fk_{t}_tenant REFERENCES tenants(id);")
    if t in NULLABLE_TENANT: w(f"UPDATE {t} SET tenant_id = 1 WHERE tenant_id IS NULL;")

w("""
-- login e recuperação de palavra-passe acontecem ANTES de se saber a empresa: estas funções (do dono das tabelas)
-- devolvem só o mínimo para a API definir o tenant e continuar dentro da política.
CREATE OR REPLACE FUNCTION auth_find_login(p_email text)
RETURNS TABLE (user_id int, tenant_id int, tenant_status varchar, tenant_status_reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT u.id, u.tenant_id, t.status, t.status_reason FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE lower(u.email) = lower(trim(p_email)) $$;
REVOKE ALL ON FUNCTION auth_find_login(text) FROM PUBLIC;""")
w("\n-- ───────────── 3. régua master e integração: uma linha por empresa (id = tenant_id) ─────────────")
w("""ALTER TABLE collection_policies DROP CONSTRAINT IF EXISTS collection_policies_id_check;
ALTER TABLE integration_settings DROP CONSTRAINT IF EXISTS ck_integration_settings_singleton;
ALTER TABLE collection_policy_step_rules DROP CONSTRAINT IF EXISTS collection_policy_step_rules_policy_id_fkey;
ALTER TABLE collection_reminder_rules DROP CONSTRAINT IF EXISTS collection_reminder_rules_policy_id_fkey;
ALTER TABLE collection_policies ALTER COLUMN id TYPE int, ALTER COLUMN id DROP DEFAULT;
ALTER TABLE integration_settings ALTER COLUMN id TYPE int, ALTER COLUMN id DROP DEFAULT;
ALTER TABLE collection_policy_step_rules ALTER COLUMN policy_id TYPE int;
ALTER TABLE collection_reminder_rules ALTER COLUMN policy_id TYPE int, ALTER COLUMN policy_id DROP DEFAULT;
ALTER TABLE collection_policies ADD CONSTRAINT ck_collection_policies_one_per_tenant CHECK (id = tenant_id);
ALTER TABLE integration_settings ADD CONSTRAINT ck_integration_settings_one_per_tenant CHECK (id = tenant_id);""")
w("-- a chave natural da ligação empresa-ERP → credor passa a ser por empresa")
w("ALTER TABLE integration_company_creditors DROP CONSTRAINT IF EXISTS integration_company_creditors_pkey;")
w("ALTER TABLE integration_company_creditors ADD CONSTRAINT integration_company_creditors_pkey PRIMARY KEY (tenant_id, company_code);")

w("\n-- ───────────── 4. (tenant_id, id) único nas tabelas referenciadas — alvo das chaves compostas ─────────────")
for p in parents:
    w(f"ALTER TABLE {p} ADD CONSTRAINT ux_{p}_tenant_id UNIQUE (tenant_id, id);")

w("\n-- ───────────── 5. chaves estrangeiras compostas: um registo nunca aponta para outra empresa ─────────────")
w("-- (com uma chave simples o PostgreSQL aceita a referência mesmo com RLS: as verificações de FK ignoram as políticas)")
for f in tenant_fks:
    d = DEL[f['del']]; col = f['col']
    if d == 'SET NULL': d = f'SET NULL ({col})'     # PG15+: não anular o tenant_id
    if d == 'SET DEFAULT': raise SystemExit('SET DEFAULT não suportado: ' + f['conname'])
    w(f"ALTER TABLE {f['tbl']} DROP CONSTRAINT IF EXISTS {f['conname']};")
    w(f"ALTER TABLE {f['tbl']} ADD CONSTRAINT {f['conname']} FOREIGN KEY (tenant_id, {col}) REFERENCES {f['ref']} (tenant_id, {f['refcol']}) ON DELETE {d};")
# os dois FKs de policy_id que largámos no passo 3 (smallint → int)
for t in ('collection_policy_step_rules','collection_reminder_rules'):
    if not any(f['tbl']==t and f['col']=='policy_id' for f in tenant_fks):
        raise SystemExit('esperado FK policy_id em '+t)

w("\n-- ───────────── 6. índices: únicos passam a ser por empresa; os restantes começam por tenant_id ─────────────")
def with_tenant(defn):
    m = re.search(r'USING (btree|brin|gin|gist|hash) \(', defn)
    return defn[:m.end()] + 'tenant_id, ' + defn[m.end():]
seen_u = set()
for i in idx:
    if i['tbl'] not in TENANT or i['pk'] or i['am'] != 'btree' or i['name'] in KEEP_GLOBAL_UNIQUE: continue
    if i['name'].startswith('ux_') and i['name'].endswith('_tenant_id'): continue
    if i['tbl'] == 'integration_company_creditors': continue
    defn = with_tenant(i['def']).replace('CREATE UNIQUE INDEX', 'CREATE UNIQUE INDEX').replace(' ON public.', ' ON ')
    if i['is_con']:
        cols = re.search(r'\((.*)\)$', with_tenant(i['def'])).group(1)
        w(f"ALTER TABLE {i['tbl']} DROP CONSTRAINT IF EXISTS {i['name']};")
        w(f"ALTER TABLE {i['tbl']} ADD CONSTRAINT {i['name']} UNIQUE ({cols});")
    else:
        w(f"DROP INDEX IF EXISTS {i['name']};")
        w(defn + ';')
    if i['uniq']: seen_u.add(i['name'])

w("\n-- ───────────── 7. daqui em diante o tenant vem SEMPRE da transacção (sem contexto: NULL → recusado) ─────────────")
for t in TENANT:
    w(f"ALTER TABLE {t} ALTER COLUMN tenant_id SET DEFAULT app_tenant_id();")
w("ALTER TABLE collection_policies ALTER COLUMN id SET DEFAULT app_tenant_id();")
w("ALTER TABLE integration_settings ALTER COLUMN id SET DEFAULT app_tenant_id();")
w("ALTER TABLE collection_reminder_rules ALTER COLUMN policy_id SET DEFAULT app_tenant_id();")
w("ALTER TABLE collection_policy_step_rules ALTER COLUMN policy_id SET DEFAULT app_tenant_id();")
open(f'{OUT}/tenancy-foundation.sql','w').write('\n'.join(out) + '\n')

# ---------------- RLS ----------------
r = []; R = r.append
R("-- GERADO por gen.py. RLS em todas as tabelas de empresa. Só tem efeito para papéis sem BYPASSRLS e que não sejam superutilizador")
R("-- (a API deve ligar-se como cobraqui_app; ver scripts/db-roles.sql).")
R("ALTER TABLE tenants ENABLE ROW LEVEL SECURITY; ALTER TABLE tenants FORCE ROW LEVEL SECURITY;")
R("DROP POLICY IF EXISTS tenant_isolation ON tenants;")
R("CREATE POLICY tenant_isolation ON tenants USING (id = app_tenant_id());")
for t in TENANT:
    chk = 'tenant_id IS NOT DISTINCT FROM app_tenant_id()' if t in NULLABLE_TENANT else 'tenant_id = app_tenant_id()'
    R(f"ALTER TABLE {t} ENABLE ROW LEVEL SECURITY; ALTER TABLE {t} FORCE ROW LEVEL SECURITY;")
    R(f"DROP POLICY IF EXISTS tenant_isolation ON {t};")
    R(f"CREATE POLICY tenant_isolation ON {t} USING (tenant_id = app_tenant_id()) WITH CHECK ({chk});")
open(f'{OUT}/tenancy-rls.sql','w').write('\n'.join(r) + '\n')

json.dump({'tenant': TENANT, 'global': sorted(GLOBAL), 'nullable': sorted(NULLABLE_TENANT), 'parents': parents,
           'compositeFks': len(tenant_fks), 'uniqueRescoped': sorted(seen_u)}, open(f'{OUT}/registry.json','w'), indent=1)
print('tenant tables', len(TENANT), '| parents', len(parents), '| composite FKs', len(tenant_fks), '| unique rescoped', len(seen_u))

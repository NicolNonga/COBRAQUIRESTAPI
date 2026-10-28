# Régua master — lembretes antes e depois do vencimento

Estado a 10/11/2026. Uma só régua master, dois contextos, o mesmo motor.

## Quem faz o quê
- **Régua master (lembretes):** é a única que fala com o devedor. Regras livres: N dias antes, no dia, N dias depois do vencimento.
- **Réguas dos agentes:** só alertas internos e tarefas (uma activa por agente/gestor). Ignoram processos com negociação activa.

## Contextos
| | Cobrança normal | Cobrança de negociações |
|---|---|---|
| Alvo | Factura por liquidar, fora de negociação activa, não em disputa | Parcela `PENDING`/`OVERDUE` de negociação `ACTIVE` |
| Mensagem ao cliente | Automática, 1 por cliente e regra, com a lista das facturas | **Nunca automática**: fica `AWAITING_APPROVAL`; agente e gestor recebem "A precisar de ti — urgente"; o agente envia (em massa ou uma a uma) ou dispensa |
| Alerta ao gestor | Gestor da carteira do devedor | Agente do processo e o seu gestor |
| Sem gestor | Alerta a quem tem `collection_policy_manage_permission` | idem |

## Regras garantidas
1. Liquidado não recebe: filtrado no motor **e** confirmado de novo no envio (`ReminderGate`). Se algo mudou, a mensagem não sai; os liquidados ficam `CANCELLED_SETTLED` e os restantes voltam ao motor (facturas) ou ao agente (parcelas).
2. Sem duplicados: índice único `(rule_id, target_type, target_id)` em `collection_reminder_executions`.
3. Negociação activa suspende a cobrança normal (facturas e régua do agente). Ao terminar, retoma no dia actual; só se recuperam os dias da janela `LADDER_CATCHUP_DAYS` (2).
4. Renegociação: parcelas novas têm ids novos → lembretes novos; as antigas ficam no histórico.
5. Lembretes "antes" e "no dia" nunca saem depois do vencimento.
6. Oposição do devedor (Lei 22/11) e falta de email/telefone ficam registadas como resultado.
7. Histórico: `GET /collection-reminders/history`.

## Onde está
- Migração `1759870000000-MasterReminders` · domínio `collection-ladders/domain/reminder.ts` · motor `application/reminder.use-cases.ts` · SQL `infrastructure/typeorm-reminder.store.ts` · envio `infrastructure/messaging/debtor-messages.handlers.ts`.
- Rotas `collection-reminders`: `config` (GET/PUT), `pending`, `pending/send`, `pending/dismiss`, `history`, `run`.
- Permissão nova: `collection_reminder_send_permission` (gestor e agente).
- Corre no job `CRON_COLLECTION_LADDERS`, depois da régua dos agentes.
- Variáveis: `cliente_nome, processo_referencia, factura_referencia, parcela_numero, valor, data_vencimento, dias_para_vencimento, dias_em_atraso, quantidade, lista`.

## Limites conhecidos
- Factura parcialmente paga: a mensagem mostra o valor total da factura, não o saldo.
- SMS sem fornecedor: fica "na fila de envio"; em `DEBTOR_MESSAGES_MODE=log` o email também não sai.
- Sem biblioteca de scripts (o modelo vive em cada regra) nem ecrã de "próximas acções programadas".
- Réguas de agentes que tinham mensagem ao devedor deixam de a enviar. Para as listar:
  `SELECT l.id, l.name, u.full_name, s.day_offset, s.debtor_channel FROM collection_ladder_steps s JOIN collection_ladders l ON l.id = s.ladder_id JOIN users u ON u.id = l.owner_user_id WHERE s.removed_at IS NULL AND s.debtor_channel <> 'NONE' AND l.archived_at IS NULL;`

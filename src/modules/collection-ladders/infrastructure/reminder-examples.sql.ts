/** texto do aviso de cobrança (linha "no dia em que entra em cobrança", ao cliente) */
export const COLLECTION_NOTICE_TEXT =
  'Caro(a) {{cliente_nome}}, até à data não recebemos o pagamento de {{quantidade}} factura(s), no total de {{valor}}:\n{{lista}}\n' +
  'Para regularizar ou combinar um plano de pagamento, contacte-nos. Se já pagou, ignore esta mensagem.';
const COLLECTION_NOTICE_SQL = `E'${COLLECTION_NOTICE_TEXT.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;

/**
 * Linhas de exemplo da régua de cobrança para uma empresa nova (todas entram desligadas).
 * (context, anchor, offset_days, to_debtor, to_agent, to_manager, channel, title, subject, message_template)
 */
export const REMINDER_EXAMPLE_ROWS = `
  ('NORMAL','DUE_DATE',-5, true,false,false,'EMAIL','Factura a vencer','A sua factura vence a {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a factura {{factura_referencia}}, no valor de {{valor}}, vence a {{data_vencimento}} (daqui a {{dias_para_vencimento}} dias).'),
  ('NORMAL','DUE_DATE',0, true,false,false,'EMAIL','Factura vence hoje','A sua factura vence hoje',
   'Caro(a) {{cliente_nome}}, a factura {{factura_referencia}}, no valor de {{valor}}, vence hoje.'),
  ('NORMAL','DUE_DATE',10, true,false,true,'EMAIL','Factura em atraso','Factura em atraso desde {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a factura {{factura_referencia}}, no valor de {{valor}}, venceu a {{data_vencimento}} e continua por pagar ({{dias_em_atraso}} dias).'),
  ('NORMAL','COLLECTION_START',0, true,true,false,'EMAIL','Aviso de cobrança','Aviso de cobrança: facturas em atraso',
   ${COLLECTION_NOTICE_SQL}),
  ('NORMAL','COLLECTION_START',30, false,true,true,'NONE','30 dias em cobrança sem acordo',NULL,
   'O processo {{processo_referencia}} de {{cliente_nome}} está há {{dias_em_cobranca}} dias em cobrança sem acordo ({{valor}}). Dar atenção.'),
  ('NEGOTIATION','DUE_DATE',-3, true,false,false,'EMAIL','Parcela a vencer','A parcela {{parcela_numero}} vence a {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a parcela {{parcela_numero}} do seu acordo (processo {{processo_referencia}}), no valor de {{valor}}, vence a {{data_vencimento}}.'),
  ('NEGOTIATION','DUE_DATE',0, true,false,false,'EMAIL','Parcela vence hoje','A parcela {{parcela_numero}} vence hoje',
   'Caro(a) {{cliente_nome}}, a parcela {{parcela_numero}} do seu acordo (processo {{processo_referencia}}), no valor de {{valor}}, vence hoje.'),
  ('NEGOTIATION','DUE_DATE',1, true,false,true,'EMAIL','Parcela vencida','A parcela {{parcela_numero}} venceu a {{data_vencimento}}',
   'Caro(a) {{cliente_nome}}, a parcela {{parcela_numero}} do seu acordo (processo {{processo_referencia}}), no valor de {{valor}}, venceu a {{data_vencimento}} e ainda não recebemos o pagamento.'),
  ('NEGOTIATION','DUE_DATE',5, false,true,true,'NONE','Parcela em atraso: dar atenção',NULL,
   'A parcela {{parcela_numero}} de {{cliente_nome}} (processo {{processo_referencia}}) está em atraso há {{dias_em_atraso}} dias. Dar atenção.')`;

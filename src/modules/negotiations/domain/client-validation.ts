import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

/**
 * Validação dos acordos pelo cliente: regras puras (sem BD).
 * Ver o documento do projecto "validacao-acordos-pelo-cliente.md".
 */

/** Crockford base32: sem I, L, O, U (não se confundem com 1 e 0 ao escrever à mão). */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10; // 50 bits; com o 2.º factor, o limite de tentativas e a validade, chega

/** Código do link (ex.: 7K3M9-QPAXT): vai no email; na base só fica o hash. */
export function generateClientCode(): string {
  let raw = '';
  for (let i = 0; i < CODE_LENGTH; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
  return formatClientCode(raw);
}

/** Aceita o código como o cliente o escrever: minúsculas, espaços, hífenes, O por 0, I/L por 1. */
export const normalizeClientCode = (input: string): string =>
  String(input ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');

export const formatClientCode = (raw: string): string => {
  const n = normalizeClientCode(raw);
  return `${n.slice(0, 5)}-${n.slice(5)}`;
};

export const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');
export const hashClientCode = (code: string): string => sha256(`client-link:${normalizeClientCode(code)}`);
export const isWellFormedCode = (code: string): boolean => normalizeClientCode(code).length === CODE_LENGTH;

/**
 * Até quando o cliente pode validar: N dias, mas nunca depois do dia do primeiro pagamento
 * (as datas do acordo deixariam de fazer sentido; o agente envia nova proposta). Fim do dia em Luanda.
 */
export function validationExpiry(now: Date, firstDueDate: string, days: number): Date {
  const byDays = new Date(now.getTime() + days * 86_400_000);
  const firstDueEnd = new Date(`${firstDueDate}T23:59:59+01:00`);
  return byDays < firstDueEnd ? byDays : firstDueEnd;
}

export type SecondFactorKind = 'NIF' | 'PHONE';

/**
 * 2.º factor: os primeiros 4 dígitos do NIF/BI (como o cliente os lê, da esquerda para a direita); sem NIF,
 * os últimos 4 do telefone (os primeiros seriam o indicativo/operadora, iguais para quase todos).
 * Como os primeiros dígitos do NIF se repetem muito (empresas 5000…), vai sempre junto com o código de 6 dígitos do email.
 */
export function secondFactorOf(debtor: { nif: string | null; phone: string | null }): { kind: SecondFactorKind; digits: string } | null {
  const nif = (debtor.nif ?? '').replace(/\D/g, '');
  if (nif.length >= 4) return { kind: 'NIF', digits: nif.slice(0, 4) };
  const phone = (debtor.phone ?? '').replace(/\D/g, '');
  if (phone.length >= 4) return { kind: 'PHONE', digits: phone.slice(-4) };
  return null;
}

/** compara em tempo constante; aceita o número completo (tira os 4 do lado certo) ou só os 4 dígitos */
export function secondFactorMatches(input: string, factor: { kind: SecondFactorKind; digits: string }): boolean {
  const all = String(input ?? '').replace(/\D/g, '');
  const four = factor.kind === 'NIF' ? all.slice(0, 4) : all.slice(-4);
  const got = Buffer.from(four.padStart(4, '#'));
  const want = Buffer.from(factor.digits.padStart(4, '#'));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Código de confirmação de 6 dígitos: vai no email, separado do link; na base só fica o hash (preso ao link). */
export const generateClientPin = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');
export const hashClientPin = (codeHash: string, pin: string): string => sha256(`client-pin:${codeHash}:${String(pin ?? '').replace(/\D/g, '')}`);
export function pinMatches(codeHash: string, input: string | null | undefined, pinHash: string): boolean {
  const got = Buffer.from(hashClientPin(codeHash, input ?? ''));
  const want = Buffer.from(pinHash);
  return got.length === want.length && timingSafeEqual(got, want);
}
/** 482913 → "482 913" (mais fácil de ler no email) */
export const formatPin = (pin: string): string => `${pin.slice(0, 3)} ${pin.slice(3)}`;

export const maskEmail = (email: string | null): string | null => {
  if (!email) return null;
  const [user, domain] = email.split('@');
  if (!domain) return '***';
  return `${user.slice(0, 1)}${'*'.repeat(Math.max(3, user.length - 1))}@${domain}`;
};

/** O que o cliente vê e aceita. O hash disto fica com o link: prova do que foi mostrado. */
export interface ClientTerms {
  negotiationId: number;
  previousNegotiationId: number | null;
  tenantName: string;
  debtorId: number;
  debtorName: string;
  debtorEmail: string | null;
  debtorNif: string | null;
  debtorPhone: string | null;
  agentName: string | null;
  currency: string;
  debtAmount: string;
  discountAmount: string;
  finalAmount: string;
  isInstallment: boolean;
  startDate: string;
  endDate: string;
  installments: Array<{ number: number; dueDate: string; amount: string }>;
  invoices: Array<{ reference: string; amount: string; dueDate: string; included: boolean }>;
}

/** primeiro pagamento: 1.ª prestação, ou a data limite de um pagamento único */
export const firstDueDate = (t: Pick<ClientTerms, 'isInstallment' | 'installments' | 'endDate'>): string =>
  t.isInstallment && t.installments.length ? [...t.installments].sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0].dueDate : t.endDate;

export function termsHash(t: ClientTerms): string {
  const canonical = {
    negotiationId: t.negotiationId,
    previousNegotiationId: t.previousNegotiationId,
    debtorId: t.debtorId,
    currency: t.currency,
    debtAmount: t.debtAmount,
    discountAmount: t.discountAmount,
    finalAmount: t.finalAmount,
    isInstallment: t.isInstallment,
    startDate: t.startDate,
    endDate: t.endDate,
    installments: [...t.installments].sort((a, b) => a.number - b.number),
    invoices: [...t.invoices].sort((a, b) => a.reference.localeCompare(b.reference)),
  };
  return sha256(JSON.stringify(canonical));
}

export const agreementCode = (id: number): string => `ACD-${String(id).padStart(5, '0')}`;

const MONEY = new Intl.NumberFormat('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (amount: string, currency: string): string => `${MONEY.format(Number(amount))} ${currency === 'AOA' ? 'Kz' : currency}`;
export const ptDate = (iso: string): string => iso.slice(0, 10).split('-').reverse().join('/');
const ptDateTime = (d: Date): string =>
  new Intl.DateTimeFormat('pt-PT', { timeZone: 'Africa/Luanda', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);

/**
 * Email ao cliente. Pensado para não parecer phishing: factos que só a empresa conhece, nada de dados sensíveis pedidos,
 * endereço por extenso + código para escrever à mão, contacto oficial pela factura, e o botão "não reconheço".
 * O detalhe (prestações) fica atrás do link e do 2.º factor: um email para o endereço errado expõe pouco.
 */
export function clientValidationEmail(t: ClientTerms, p: { code: string; pin: string; portalUrl: string; expiresAt: Date }): { subject: string; text: string } {
  const code = agreementCode(t.negotiationId);
  const reneg = t.previousNegotiationId != null;
  const refs = t.invoices.map((i) => i.reference);
  const facturas = refs.length === 0 ? '' : refs.length <= 4 ? ` para ${refs.length === 1 ? 'a factura' : 'as facturas'} ${refs.join(', ')}` : ` para ${refs.length} facturas`;
  const plano = t.isInstallment
    ? `${t.installments.length} prestações, a primeira a ${ptDate(firstDueDate(t))}`
    : `pagamento único até ${ptDate(t.endDate)}`;
  const quem = t.agentName ? ` com o(a) nosso(a) colaborador(a) ${t.agentName}` : '';
  return {
    subject: `${t.tenantName}: confirme ${reneg ? 'a alteração ao' : 'o'} acordo de pagamento ${reneg ? agreementCode(t.previousNegotiationId as number) : code}`,
    text: [
      `Exmo(a). Sr(a). ${t.debtorName},`,
      '',
      reneg
        ? `Na sequência do contacto${quem}, registámos uma proposta de alteração ao seu acordo de pagamento ${agreementCode(t.previousNegotiationId as number)}${facturas}: ${money(t.finalAmount, t.currency)}, ${plano}.`
        : `Na sequência do contacto${quem}, registámos uma proposta de acordo de pagamento${facturas}: ${money(t.finalAmount, t.currency)}, ${plano}.`,
      '',
      reneg
        ? 'A alteração só entra em vigor depois da sua confirmação. Até lá, o acordo actual mantém-se.'
        : 'O acordo só entra em vigor depois da sua confirmação.',
      '',
      'Para ver os detalhes e confirmar (ou recusar):',
      `  ${p.portalUrl}/${p.code}`,
      `Pode também escrever ${p.portalUrl} no navegador e introduzir o código ${p.code}.`,
      '',
      `Código de confirmação: ${formatPin(p.pin)}`,
      `A página pede este código e ${t.debtorNif ? 'os primeiros 4 dígitos do seu NIF/BI' : 'os últimos 4 dígitos do seu telefone'}. Não partilhe o código com ninguém.`,
      `Válido até ${ptDateTime(p.expiresAt)}.`,
      '',
      'PARA SUA SEGURANÇA',
      '  - Nunca lhe pediremos palavras-passe, dados bancários, cartões ou pagamentos através desta página.',
      `  - Se não reconhece esta proposta, escolha "Não reconheço este acordo" na página, ou ligue para o número que consta da sua factura (não use contactos que só apareçam nesta mensagem).`,
      '',
      'Com os melhores cumprimentos,',
      t.tenantName,
      `Referência: ${code}`,
    ].join('\n'),
  };
}

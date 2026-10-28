import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Idempotent } from '@/infrastructure/idempotency/idempotent.decorator';
import { AuthenticatedUser } from '@/shared/application/authenticated-user';
import { CurrentUser } from '@/shared/presentation/current-user.decorator';
import { IdPipe } from '@/shared/presentation/id-param.dto';
import { RequirePermissions } from '@/modules/auth/presentation/require-permissions.decorator';
import { ApiSort, parseSort } from '@/shared/presentation/criteria-query.dto';
import { NEGOTIATION_SORTABLE } from '../domain/negotiation.repository';
import { CancelNegotiationUseCase } from '../application/cancel-negotiation.use-case';
import * as L from '../application/negotiation-lifecycle.use-cases';
import { RenegotiateUseCase, RenegotiationBalanceUseCase } from '../application/renegotiate.use-case';
import { CreateNegotiationUseCase } from '../application/create-negotiation.use-case';
import { NegotiationQueriesUseCase } from '../application/negotiation-queries.use-case';
import { NegotiationSimulatorUseCase } from '../application/negotiation-simulator.use-case';
import {
  CancelNegotiationDto,
  ReasonDto,
  RenegotiateDto,
  DecideInclusionDto,
  RenegotiationBalanceQuery,
  CreateNegotiationDto,
  ListNegotiationsQuery,
  SimulateInstallmentsDto,
  SimulateOverdueDto,
  SimulateValuesDto,
} from './dto/negotiation.dto';
import { P } from '@/modules/access-control/domain/permission-catalog';
import { resolveTeamScope } from '@/shared/application/team-scope';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { collectAllPages } from '@/shared/application/export-all';
import { activeFilters, entityName, exportUserName, pdfResponse, rangeLabel, yesNo } from '@/shared/presentation/pdf-export';
import { negotiationsPdf, NEGOTIATION_LABEL } from '@/modules/reports/application/list-pdfs';
import { InvoiceStateCode } from '@/modules/catalogs/domain/state-catalog.port';
import { PaginationQueryDto } from '@/shared/presentation/pagination.dto';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { fromBody, fromParam, VisibleTo } from '@/modules/auth/presentation/visible-to.decorator';
import { DecideInclusionRequestsUseCase, ListInclusionRequestsUseCase } from '../application/inclusion-requests.use-cases';
import { ClientValidationStatusUseCase, ResendClientValidationUseCase } from '../application/client-validation.use-cases';

class NegotiationInvoicesQuery extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: InvoiceStateCode, description: 'Filtrar por estado da factura' })
  @IsOptional() @IsIn(Object.values(InvoiceStateCode))
  state?: InvoiceStateCode;
}

@ApiTags('Negociações')
@ApiBearerAuth()
@Controller('negotiations')
export class NegotiationsController {
  constructor(
    private readonly create: CreateNegotiationUseCase,
    private readonly cancel: CancelNegotiationUseCase,
    private readonly queries: NegotiationQueriesUseCase,
    private readonly simulator: NegotiationSimulatorUseCase,
    private readonly approve: L.ApproveNegotiationUseCase,
    private readonly reject: L.RejectNegotiationUseCase,
    private readonly breakOne: L.BreakNegotiationUseCase,
    private readonly balance: RenegotiationBalanceUseCase,
    private readonly renegotiate: RenegotiateUseCase,
    private readonly listInclusion: ListInclusionRequestsUseCase,
    private readonly decideInclusionUc: DecideInclusionRequestsUseCase,
    private readonly clientValidationStatusUc: ClientValidationStatusUseCase,
    private readonly resendClientValidationUc: ResendClientValidationUseCase,
    private readonly cfg: ConfigService,
    @InjectDataSource() private readonly ds: DataSource,
  ) {}

  @VisibleTo('process', fromBody('processes', 'id'))
  @Post()
  @Idempotent() // Idempotency-Key obrigatório: um duplo clique não cria dois acordos
  @ApiOperation({ summary: 'Criar negociação (atómica, valida dívida real dos processos, locks de linha)' })
  @RequirePermissions(P.NEGOTIATION_CREATE)
  async store(@CurrentUser() me: AuthenticatedUser, @Body() d: CreateNegotiationDto) {
    const neg = await this.create.execute(
      {
        debtAmount: d.debtAmount,
        discountAmount: d.discountAmount,
        discountRate: d.discountRate,
        totalAmount: d.totalAmount,
        finalAmount: d.finalAmount,
        effectiveDate: d.effectiveDate,
        startDate: d.startDate,
        endDate: d.endDate,
        isInstallment: d.isInstallmentment,
        isEqualInstallments: d.isParcelaIgual,
        totalInstallments: d.totalInstallments ?? null,
        processIds: d.processes.map((p) => p.id),
        notes: d.notes,
        installments: d.installmentments?.map((p) => ({
          installmentNumber: p.installmentNumber,
          amount: p.installmentAmount,
          percentage: p.installmentPercentage,
          dueDate: p.dueDate,
          penaltyPercentage: p.penaltyPercentage,
        })),
      },
      me.id,
    );
    const cv = neg.clientValidation;
    return {
      message: neg.status === 'PENDING_APPROVAL'
        ? 'Negociação criada; aguarda aprovação. Depois de aprovada, segue para o cliente validar.'
        : cv?.delivery === 'QUEUED'
          ? `Negociação criada. Enviámos ao cliente (${cv.sentTo}) o pedido de validação: só entra em vigor quando ele confirmar.`
          : 'Negociação criada, à espera da validação do cliente. O cliente não pode receber o email (sem email ou opôs-se); um pagamento confirmado também conta como aceitação.',
      data: { ...(await this.queries.byId(neg.id)), clientValidation: cv },
    };
  }

  @Get()
  @ApiOperation({ summary: 'Listar negociações (search: devedor/NIF)', description: `Ordenação: ${NEGOTIATION_SORTABLE.join(', ')}` })
  @ApiSort(NEGOTIATION_SORTABLE, 'createdAt:desc')
  @RequirePermissions(P.NEGOTIATION_VIEW)
  index(@CurrentUser() me: AuthenticatedUser, @Query() q: ListNegotiationsQuery) {
    return this.queries.list({ ...q, scope: resolveTeamScope(me, P.AGENTS_VIEW_ALL), statuses: q.status, sort: parseSort(q.sort, NEGOTIATION_SORTABLE) });
  }

  @Get('export/pdf')
  @ApiOperation({ summary: 'Exportar em PDF as negociações que correspondem aos filtros (todas as linhas que correspondem aos filtros)' })
  @RequirePermissions(P.NEGOTIATION_VIEW)
  async exportPdf(@CurrentUser() me: AuthenticatedUser, @Query() q: ListNegotiationsQuery) {
    const sort = parseSort(q.sort, NEGOTIATION_SORTABLE);
    const all = await collectAllPages((page, perPage) => this.queries.list({ ...q, scope: resolveTeamScope(me, P.AGENTS_VIEW_ALL), statuses: q.status, sort, page, perPage }));
    const filters = activeFilters([
      ['Pesquisa', q.search], ['Estado', q.status?.length ? q.status.map((x) => NEGOTIATION_LABEL[x] ?? x).join(', ') : null],
      ['Devedor', await entityName(this.ds, 'debtors', q.debtorId)], ['Criado por', await entityName(this.ds, 'users', q.createdById)],
      ['Modalidade', yesNo(q.isInstallment, 'Em prestações', 'Pagamento único')],
      ['Dívida mínima', q.minTotal], ['Dívida máxima', q.maxTotal], ['Data efectiva', rangeLabel(q.effectiveFrom, q.effectiveTo)],
    ]);
    return pdfResponse(negotiationsPdf(all.rows, { generatedBy: await exportUserName(this.ds, me), filters, total: all.total, truncated: all.truncated }), 'negociacoes');
  }

  @Post('calculate-values')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simular desconto e total' })
  @RequirePermissions(P.NEGOTIATION_CREATE)
  values(@Body() d: SimulateValuesDto) {
    return { data: this.simulator.values(d.debtAmount, d.discountRate) };
  }

  @Post('generate-installments')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simular prestações (soma sempre exacta)' })
  @RequirePermissions(P.NEGOTIATION_CREATE)
  installments(@Body() d: SimulateInstallmentsDto) {
    return { data: this.simulator.installments(d) };
  }

  @Post('calculate-overdue')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simular multa + juros compostos de prestação em atraso' })
  @RequirePermissions(P.NEGOTIATION_CREATE)
  overdue(@Body() d: SimulateOverdueDto) {
    return { data: this.simulator.overdue(d) };
  }

  @Get('settings')
  @ApiOperation({ summary: 'Limites usados nos acordos (multa máxima, desconto sem aprovação, base)' })
  @RequirePermissions(P.NEGOTIATION_VIEW)
  settings() {
    return {
      data: {
        maxPenaltyPercent: String(this.cfg.get('MAX_PENALTY_PERCENT', 2)),
        approvalDiscountLimitPercent: String(this.cfg.get('NEGOTIATION_APPROVAL_DISCOUNT_LIMIT_PERCENT', 10)),
        lateMonthlyInterestPercent: String(this.cfg.get('NEGOTIATION_LATE_MONTHLY_INTEREST_PERCENT', 1)),
      },
    };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Get(':id')
  @RequirePermissions(P.NEGOTIATION_VIEW)
  @ApiOperation({ summary: 'Detalhe: prestações (pago / em falta), processos e resumo das facturas por processo (lista em /:id/invoices)' })
  async show(@Param('id', IdPipe) id: number) {
    return { data: await this.queries.byId(id) };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Get(':id/invoices')
  @RequirePermissions(P.NEGOTIATION_VIEW)
  @ApiOperation({ summary: 'Facturas dos processos do acordo, paginadas (ordem: vencimento)' })
  invoices(@Param('id', IdPipe) id: number, @Query() q: NegotiationInvoicesQuery) {
    return this.queries.invoices(id, q.page, q.perPage, q.state);
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Post(':id/cancel')
  @HttpCode(200)
  @Idempotent({ required: false })
  @RequirePermissions(P.NEGOTIATION_CANCEL)
  async cancelOne(@Param('id', IdPipe) id: number, @Body() d: CancelNegotiationDto) {
    await this.cancel.execute(id, d.reason);
    return { message: 'Negociação cancelada' };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Aprovar (gestor de quem criou ou permissão negotiation_approve_permission; nunca quem criou)' })
  async approveOne(@CurrentUser() me: AuthenticatedUser, @Param('id', IdPipe) id: number) {
    const sent = await this.approve.execute(me, id);
    return { message: 'Negociação aprovada e enviada ao cliente para validação: entra em vigor quando ele confirmar', data: { clientValidation: sent } };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Post(':id/reject')
  @HttpCode(200)
  async rejectOne(@CurrentUser() me: AuthenticatedUser, @Param('id', IdPipe) id: number, @Body() d: ReasonDto) {
    await this.reject.execute(me, id, d.reason);
    return { message: 'Negociação rejeitada; processos libertados' };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Post(':id/break')
  @HttpCode(200)
  @RequirePermissions('negotiation_break_permission')
  @ApiOperation({ summary: 'Quebrar o acordo manualmente (liberta os processos para renegociação)' })
  async breakNegotiation(@CurrentUser() me: AuthenticatedUser, @Param('id', IdPipe) id: number, @Body() d: ReasonDto) {
    await this.breakOne.execute(me, id, d.reason);
    return { message: 'Acordo quebrado' };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Get(':id/client-validation')
  @RequirePermissions(P.NEGOTIATION_VIEW)
  @ApiOperation({ summary: 'Validação pelo cliente: links enviados, estado do email, tentativas, decisão e envios restantes' })
  async clientValidationStatus(@Param('id', IdPipe) id: number) {
    return { data: await this.clientValidationStatusUc.execute(id) };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Post(':id/client-validation/resend')
  @HttpCode(200)
  @Idempotent({ required: false })
  @RequirePermissions(P.NEGOTIATION_CREATE)
  @ApiOperation({ summary: 'Reenviar o pedido de validação ao cliente (novo link; o anterior deixa de valer; máx. 3 por dia)' })
  async resendClientValidation(@CurrentUser() me: AuthenticatedUser, @Param('id', IdPipe) id: number) {
    const data = await this.resendClientValidationUc.execute(id, me.id);
    return {
      message: data.delivery === 'QUEUED' ? `Novo pedido de validação enviado para ${data.sentTo}` : 'Não foi possível enviar: o cliente não tem email ou opôs-se a contactos por email',
      data,
    };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Get(':id/renegotiation-balance')
  @ApiOperation({ summary: 'Saldo para renegociar: capital em aberto + multa + juros, por prestação' })
  @RequirePermissions(P.NEGOTIATION_VIEW)
  async renegotiationBalance(@Param('id', IdPipe) id: number, @Query() q: RenegotiationBalanceQuery) {
    return { data: await this.balance.execute(id, q.includeRequestIds ?? []) };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Get(':id/inclusion-requests')
  @RequirePermissions(P.NEGOTIATION_VIEW)
  @ApiOperation({ summary: 'Facturas vencidas fora do acordo: pendentes de inclusão e histórico (decisões, inclusões, libertadas)' })
  async inclusionRequests(@Param('id', IdPipe) id: number) {
    return { data: await this.listInclusion.execute(id) };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Post(':id/inclusion-requests/decision')
  @HttpCode(200)
  @Idempotent({ required: false })
  @RequirePermissions(P.NEGOTIATION_CREATE)
  @ApiOperation({ summary: 'Registar a resposta do cliente: ACCEPTED, DECLINED, NO_RESPONSE ou PENDING (reabrir). A inclusão faz-se depois em /renegotiate' })
  async decideInclusion(@CurrentUser() me: AuthenticatedUser, @Param('id', IdPipe) id: number, @Body() d: DecideInclusionDto) {
    const data = await this.decideInclusionUc.execute(id, { requestIds: d.requestIds, decision: d.decision, channel: d.channel, notes: d.notes }, me.id);
    const msg = { ACCEPTED: 'Aceitação registada: pode incluir as facturas renegociando o acordo', DECLINED: 'Recusa registada: as facturas ficam fora do acordo', NO_RESPONSE: 'Registado sem resposta: as facturas ficam fora do acordo', PENDING: 'Pendência reaberta' }[d.decision];
    return { message: msg, data };
  }

  @VisibleTo('negotiation', fromParam('id'))
  @Post(':id/renegotiate')
  @Idempotent()
  @ApiOperation({ summary: 'Renegociar (atómico): o saldo de abertura é calculado no servidor; aprovação só acima do limite' })
  @RequirePermissions(P.NEGOTIATION_CREATE)
  async renegotiateOne(@CurrentUser() me: AuthenticatedUser, @Param('id', IdPipe) id: number, @Body() d: RenegotiateDto) {
    const r = await this.renegotiate.execute(
      id,
      {
        discountAmount: d.discountAmount,
        discountRate: d.discountRate,
        totalAmount: d.totalAmount,
        finalAmount: d.finalAmount,
        effectiveDate: d.effectiveDate,
        startDate: d.startDate,
        endDate: d.endDate,
        isInstallment: d.isInstallmentment,
        isEqualInstallments: d.isParcelaIgual,
        totalInstallments: d.totalInstallments ?? null,
        notes: d.notes,
        includeRequestIds: d.includeRequestIds,
        installments: d.installmentments?.map((p) => ({
          installmentNumber: p.installmentNumber,
          amount: p.installmentAmount,
          percentage: p.installmentPercentage,
          dueDate: p.dueDate,
          penaltyPercentage: p.penaltyPercentage,
        })),
      },
      me.id,
    );
    return {
      message: r.status === 'PENDING_APPROVAL'
        ? 'Proposta de renegociação criada; aguarda aprovação. O acordo actual mantém-se.'
        : 'Proposta de renegociação enviada ao cliente. O acordo actual mantém-se até ele confirmar.',
      data: { ...r, negotiation: await this.queries.byId(r.id) },
    };
  }
}

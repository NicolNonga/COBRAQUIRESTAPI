import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { P } from '@/modules/access-control/domain/permission-catalog';
import { RequirePermissions } from '@/modules/auth/presentation/require-permissions.decorator';
import { AuthenticatedUser } from '@/shared/application/authenticated-user';
import { ListQueryDto } from '@/shared/presentation/criteria-query.dto';
import { CurrentUser } from '@/shared/presentation/current-user.decorator';
import { PendingRemindersUseCase, ReminderConfigUseCase, ReminderExceptionsUseCase, RunRemindersUseCase } from '../application/reminder.use-cases';
import { IdPipe } from '@/shared/presentation/id-param.dto';
import { DismissRemindersDto, ReminderExceptionDto, ReminderHistoryQuery, ReminderIdsDto, SaveRemindersDto } from './dto/reminder.dto';

@ApiTags('Régua de cobrança')
@ApiBearerAuth()
@Controller('collection-reminders')
export class CollectionRemindersController {
  constructor(
    private readonly config: ReminderConfigUseCase,
    private readonly pendingUc: PendingRemindersUseCase,
    private readonly run: RunRemindersUseCase,
    private readonly exceptionsUc: ReminderExceptionsUseCase,
  ) {}

  @Get('config')
  @ApiOperation({ summary: 'Régua de cobrança: partes activas, linhas, canais permitidos, intervalo mínimo e variáveis' })
  @RequirePermissions(P.LADDER_VIEW)
  async show() {
    return { data: await this.config.get() };
  }

  @Put('config')
  @ApiOperation({ summary: 'Gravar os lembretes (lista completa: regras sem id são criadas; as que faltarem são removidas)' })
  @RequirePermissions(P.POLICY_MANAGE)
  async save(@Body() dto: SaveRemindersDto) {
    const r = await this.config.save(dto);
    return { message: 'Régua de cobrança guardada', data: r };
  }

  @Get('pending')
  @ApiOperation({ summary: 'Lembretes de parcelas à espera de decisão (os meus; o gestor vê os da equipa)' })
  @RequirePermissions(P.REMINDER_SEND)
  pending(@CurrentUser() me: AuthenticatedUser, @Query() q: ListQueryDto) {
    return this.pendingUc.list(me, { page: q.page, perPage: q.perPage });
  }

  @Post('pending/send')
  @HttpCode(200)
  @ApiOperation({ summary: 'Enviar ao devedor os lembretes escolhidos (um ou vários). Confirma de novo que a parcela continua por liquidar.' })
  @RequirePermissions(P.REMINDER_SEND)
  async send(@CurrentUser() me: AuthenticatedUser, @Body() dto: ReminderIdsDto) {
    const r = await this.pendingUc.send(me, dto.ids);
    const extra = [
      r.alreadySettled ? `${r.alreadySettled} já estavam liquidados` : '',
      r.suppressedByOpposition ? `${r.suppressedByOpposition} não saíram porque o devedor se opôs ao contacto` : '',
      r.noContact ? `${r.noContact} sem email/telefone` : '',
    ].filter(Boolean).join('; ');
    return { message: `${r.sent} lembrete(s) enviado(s)${extra ? ` (${extra})` : ''}`, data: r };
  }

  @Post('pending/dismiss')
  @HttpCode(200)
  @ApiOperation({ summary: 'Dispensar lembretes pendentes (por exemplo, pagamento já acertado)' })
  @RequirePermissions(P.REMINDER_SEND)
  async dismiss(@CurrentUser() me: AuthenticatedUser, @Body() dto: DismissRemindersDto) {
    const r = await this.pendingUc.dismiss(me, dto.ids, dto.note?.trim() || null);
    return { message: `${r.dismissed} lembrete(s) dispensado(s)`, data: r };
  }

  @Get('exceptions')
  @ApiOperation({ summary: 'Clientes em que os lembretes de parcelas só saem depois de o agente aprovar' })
  @RequirePermissions(P.LADDER_VIEW)
  exceptions(@Query() q: ListQueryDto) {
    return this.exceptionsUc.list({ page: q.page, perPage: q.perPage, search: q.search });
  }

  @Get('exceptions/:debtorId')
  @ApiOperation({ summary: 'O cliente está na lista de excepções? (null = não está)' })
  @RequirePermissions(P.LADDER_VIEW)
  async exceptionOf(@Param('debtorId', IdPipe) debtorId: number) {
    return { data: await this.exceptionsUc.of(debtorId) };
  }

  @Post('exceptions')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pôr um cliente na lista de excepções (o agente aprova os lembretes de parcelas antes de saírem)' })
  @RequirePermissions(P.REMINDER_EXCEPTION_MANAGE)
  async addException(@CurrentUser() me: AuthenticatedUser, @Body() dto: ReminderExceptionDto) {
    const r = await this.exceptionsUc.add(me, dto.debtorId, dto.note?.trim() || null);
    return { message: r.added ? 'Cliente adicionado: os lembretes de parcelas passam a esperar pela aprovação do agente' : 'O cliente já estava na lista', data: r };
  }

  @Delete('exceptions/:debtorId')
  @ApiOperation({ summary: 'Tirar um cliente da lista de excepções (os lembretes de parcelas voltam a sair automaticamente)' })
  @RequirePermissions(P.REMINDER_EXCEPTION_MANAGE)
  async removeException(@Param('debtorId', IdPipe) debtorId: number) {
    const r = await this.exceptionsUc.remove(debtorId);
    return { message: r.removed ? 'Cliente retirado: os lembretes de parcelas voltam a sair automaticamente' : 'O cliente não estava na lista', data: r };
  }

  @Get('history')
  @ApiOperation({ summary: 'Histórico de lembretes executados (enviados, pendentes, dispensados, cancelados, suprimidos)' })
  @RequirePermissions(P.LADDER_VIEW)
  history(@CurrentUser() me: AuthenticatedUser, @Query() q: ReminderHistoryQuery) {
    return this.pendingUc.history(me, { page: q.page, perPage: q.perPage, context: q.context, status: q.status, debtorId: q.debtorId });
  }

  @Post('run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Executar os lembretes agora (normalmente correm no job diário)' })
  @RequirePermissions(P.LADDER_RUN)
  async runNow() {
    return { data: await this.run.execute() };
  }
}

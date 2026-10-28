import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { ListQueryDto } from '@/shared/presentation/criteria-query.dto';
import { DEBTOR_CHANNELS, DebtorChannel } from '../../domain/ladder';
import { REMINDER_ANCHORS, REMINDER_CONTEXTS, REMINDER_LIMITS, REMINDER_STATUSES, REMINDER_VARIABLES, ReminderAnchor, ReminderContext, ReminderStatus } from '../../domain/reminder';

export class ReminderRuleDto {
  @ApiPropertyOptional({ description: 'Enviar para alterar um lembrete existente; omitir para criar' })
  @IsOptional() @IsInt() @Min(1)
  id?: number;

  @ApiProperty({ enum: REMINDER_CONTEXTS, description: 'NORMAL = clientes sem acordo (facturas, processos); NEGOTIATION = parcelas de acordos em vigor' })
  @IsIn(REMINDER_CONTEXTS)
  context: ReminderContext;

  @ApiProperty({ enum: REMINDER_ANCHORS, description: 'DUE_DATE = vencimento da factura/parcela; COLLECTION_START = entrada do processo em cobrança (só alertas internos)' })
  @IsIn(REMINDER_ANCHORS)
  anchor: ReminderAnchor;

  @ApiProperty({ example: -5, description: 'Negativo = dias antes; 0 = no dia; positivo = dias depois' })
  @IsInt() @Min(REMINDER_LIMITS.minOffset) @Max(REMINDER_LIMITS.maxOffset)
  offsetDays: number;

  @ApiProperty({ description: 'Mensagem ao cliente' }) @IsBoolean() toDebtor: boolean;
  @ApiProperty({ description: 'Alerta interno ao agente do processo' }) @IsBoolean() toAgent: boolean;
  @ApiProperty({ description: 'Alerta interno ao gestor da carteira' }) @IsBoolean() toManager: boolean;

  @ApiProperty({ enum: DEBTOR_CHANNELS, description: 'Canal para o cliente (NONE quando a linha é só para agente/gestor)' })
  @IsIn(DEBTOR_CHANNELS)
  channel: DebtorChannel;

  @ApiProperty({ example: 'Lembrete de pagamento' })
  @IsString() @IsNotEmpty() @MaxLength(150)
  title: string;

  @ApiPropertyOptional({ example: 'A sua factura vence em {{dias_para_vencimento}} dias' })
  @IsOptional() @IsString() @MaxLength(200)
  subject?: string | null;

  @ApiProperty({ description: `Variáveis: ${REMINDER_VARIABLES.map((v) => `{{${v}}}`).join(', ')}` })
  @IsString() @IsNotEmpty() @MaxLength(4000)
  messageTemplate: string;

  @ApiProperty() @IsBoolean()
  isActive: boolean;
}

export class SaveRemindersDto {
  @ApiProperty() @IsBoolean() normalEnabled: boolean;
  @ApiProperty() @IsBoolean() negotiationEnabled: boolean;

  @ApiProperty({ type: [ReminderRuleDto] })
  @IsArray() @ArrayMaxSize(REMINDER_LIMITS.maxRules) @ValidateNested({ each: true }) @Type(() => ReminderRuleDto)
  rules: ReminderRuleDto[];
}

export class ReminderIdsDto {
  @ApiProperty({ type: [Number], description: 'Um ou vários lembretes pendentes' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsInt({ each: true }) @Min(1, { each: true })
  ids: number[];
}

export class DismissRemindersDto extends ReminderIdsDto {
  @ApiPropertyOptional({ example: 'Pagamento já acertado; falta registar' })
  @IsOptional() @IsString() @MaxLength(500)
  note?: string;
}

export class ReminderExceptionDto {
  @ApiProperty() @IsInt() @Min(1) debtorId: number;
  @ApiPropertyOptional({ example: 'Paga sempre no fim do mês; o agente confirma antes' })
  @IsOptional() @IsString() @MaxLength(500)
  note?: string;
}

export class ReminderHistoryQuery extends ListQueryDto {
  @ApiPropertyOptional({ enum: REMINDER_CONTEXTS }) @IsOptional() @IsIn(REMINDER_CONTEXTS) context?: ReminderContext;
  @ApiPropertyOptional({ enum: REMINDER_STATUSES }) @IsOptional() @IsIn(REMINDER_STATUSES) status?: ReminderStatus;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) debtorId?: number;
}

import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { Public } from '@/modules/auth/presentation/public.decorator';
import { PublicAgreementUseCase, PublicDecision } from '../application/public-agreement.use-case';

class FactorDto {
  @ApiProperty({ example: '5000', description: 'Primeiros 4 dígitos do NIF/BI (sem NIF: últimos 4 do telefone)' })
  @IsString() @Matches(/^\D*\d\D*\d\D*\d\D*\d\D*$/, { message: 'Indique 4 dígitos' })
  factor: string;
  @ApiPropertyOptional({ example: '482913', description: 'Código de confirmação de 6 dígitos que vem no email' })
  @IsOptional() @IsString() @Matches(/^\D*(\d\D*){6}$/, { message: 'O código de confirmação tem 6 dígitos' })
  pin?: string;
}

class DecisionDto extends FactorDto {
  @ApiProperty({ enum: ['CONFIRM', 'DECLINE', 'NOT_RECOGNIZED'] })
  @IsIn(['CONFIRM', 'DECLINE', 'NOT_RECOGNIZED'])
  decision: PublicDecision;
  @ApiPropertyOptional({ description: 'Comentário do cliente (opcional)' })
  @IsOptional() @IsString() @MaxLength(1000)
  notes?: string;
}

/**
 * Página do cliente para validar um acordo (sem login). O código vem no email.
 * Limite de pedidos por IP e, por link, 5 tentativas erradas do 2.º factor.
 */
@ApiTags('Validação de acordos (público)')
@Public()
@Throttle({ default: { limit: 20, ttl: 60_000 } })
@Controller('public/agreements')
export class PublicAgreementsController {
  constructor(private readonly agreements: PublicAgreementUseCase) {}

  @Get(':code')
  @ApiOperation({ summary: 'Estado do link e o que é pedido (sem valores nem dados pessoais antes do 2.º factor)' })
  async summary(@Param('code') code: string) {
    return { data: await this.agreements.summary(code) };
  }

  @Post(':code/view')
  @HttpCode(200)
  @ApiOperation({ summary: 'Detalhes do acordo, depois do 2.º factor' })
  async view(@Param('code') code: string, @Body() d: FactorDto) {
    return { data: await this.agreements.view(code, d.factor, d.pin) };
  }

  @Post(':code/decision')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Confirmar, recusar ou "não reconheço este acordo"' })
  async decide(@Param('code') code: string, @Body() d: DecisionDto, @Req() req: Request) {
    const r = await this.agreements.decide(code, { factor: d.factor, pin: d.pin, decision: d.decision, notes: d.notes }, {
      ip: req.ip ?? null,
      userAgent: String(req.headers['user-agent'] ?? '') || null,
    });
    const message = {
      CONFIRM: 'Obrigado. O acordo foi confirmado e está em vigor.',
      DECLINE: 'A sua resposta foi registada: o acordo não foi aceite.',
      NOT_RECOGNIZED: 'Obrigado por nos avisar. Vamos verificar esta proposta; nenhum acordo entra em vigor sem a sua confirmação.',
    }[d.decision];
    return { message, data: r };
  }
}

import { ClassSerializerInterceptor, INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { allowedOrigins, csrfOriginGuard } from './modules/auth/presentation/session-cookie';

/** Configuração HTTP comum à API e aos testes ponta a ponta (prefixo, segurança, validação). */
export function configureApp(app: NestExpressApplication | INestApplication, cfg: ConfigService): void {
  const express = app as NestExpressApplication;
  express.set('trust proxy', 1); // IP real atrás de load balancer (logs/auditoria/throttling)
  express.use(helmet());
  const origins = cfg.get<string>('CORS_ORIGINS', '*');
  if (cfg.get('NODE_ENV') === 'production' && origins === '*') throw new Error('CORS_ORIGINS não pode ser "*" em produção');
  express.use(csrfOriginGuard(allowedOrigins(cfg)));
  app.enableCors({ origin: origins === '*' ? true : origins.split(',').map((o) => o.trim()), credentials: true, exposedHeaders: ['x-request-id', 'Idempotent-Replayed', 'Content-Disposition'] });
  app.setGlobalPrefix('api', { exclude: ['health'] });
  app.enableVersioning({ type: VersioningType.HEADER, header: 'x-api-version' });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // remove campos não declarados nos DTOs (mass assignment)
      forbidNonWhitelisted: cfg.get<boolean>('REJECT_UNKNOWN_FIELDS', false),
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));
  app.enableShutdownHooks(); // fecha pool de BD e termina jobs com graça (SIGTERM)
}

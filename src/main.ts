import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  const cfg = app.get(ConfigService);
  const logger = app.get(Logger);
  app.useLogger(logger);

  configureApp(app, cfg);

  // a documentação lista toda a superfície da API: só se ligada de propósito em produção
  if (cfg.get<boolean>('SWAGGER_ENABLED', false)) {
    const swagger = new DocumentBuilder()
      .setTitle('Cobra Aqui API')
      .setDescription(
        'API de gestão de cobranças. Todas as rotas exigem JWT (Bearer) excepto login e recuperação de palavra-passe. ' +
          'Valores monetários trafegam como string decimal ("1234.50"). Operações financeiras aceitam/exigem o header Idempotency-Key.',
      )
      .setVersion('1.0.0')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' })
      .build();
    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, swagger), {
      swaggerOptions: { persistAuthorization: true, displayRequestDuration: true },
    });
  }

  const port = cfg.get<number>('PORT', 3333);
  await app.listen(port, '0.0.0.0');
  logger.log(`API em http://localhost:${port}/api — Swagger ${cfg.get<boolean>('SWAGGER_ENABLED', false) ? 'em /api/docs' : 'desligado'}`, 'Bootstrap');
}

void bootstrap();

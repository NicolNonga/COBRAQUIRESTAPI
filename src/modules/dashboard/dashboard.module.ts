import { Module } from '@nestjs/common';
import { WorklistDigestUseCase } from './application/worklist-digest.use-case';
import { DashboardUseCase } from './application/dashboard.use-case';
import { DashboardQueries } from './domain/dashboard.port';
import { SqlDashboardQueries } from './infrastructure/sql-dashboard.queries';
import { SqlWorklistQueries } from './infrastructure/sql-worklist.queries';
import { DashboardController } from './presentation/dashboard.controller';

@Module({
  controllers: [DashboardController],
  providers: [{ provide: DashboardQueries, useClass: SqlDashboardQueries }, DashboardUseCase, SqlWorklistQueries, WorklistDigestUseCase],
  exports: [WorklistDigestUseCase],
})
export class DashboardModule {}

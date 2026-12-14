import { Module } from '@nestjs/common';
import { HrDataService } from './hr-data.service';
import { HrSetupService } from './hr-setup.service';
import { ApprovalsService } from './approvals.service';
import { HrController } from './hr.controller';

/** Offices, shifts, leave types, employee profiles and the approvals inbox. */
@Module({
  controllers: [HrController],
  providers: [HrDataService, HrSetupService, ApprovalsService],
  exports: [HrDataService, ApprovalsService],
})
export class HrModule {}

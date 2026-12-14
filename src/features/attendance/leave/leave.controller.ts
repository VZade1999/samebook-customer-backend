import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AppLogger } from 'src/common/logger/logger.service';
import { LeaveService, LeaveRequester } from './leave.service';
import { ApprovalsService } from '../hr/approvals.service';
import { errorRes, failedRes, successRes } from 'src/Util/response.util';
import { CreateLeaveDto } from './dto/createLeave.dto';
import { ReviewLeaveDto } from './dto/reviewLeave.dto';
import { AuthGuard } from '../../../middlewares/auth.guard';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { ModuleGuard } from '../../../company-modules/module.guard';
import { RequireModule } from '../../../company-modules/require-module.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';

@UseGuards(AuthGuard, ModuleGuard, PermissionsGuard)
@RequireModule('attendance')
@Controller('leave')
export class LeaveController {
  constructor(
    private readonly leaveService: LeaveService,
    private readonly approvals: ApprovalsService,
    private readonly appLogger: AppLogger,
  ) {}

  @Post('/request')
  @RequirePermissions('attendance.view')
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async requestLeave(@Req() req: Request, @Res() res: Response, @Body() body: CreateLeaveDto) {
    const log = this.appLogger.forContext('LeaveController', 'requestLeave', {
      ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
    });

    log.info('Request received');
    try {
      const response = await this.leaveService.requestLeave(body, this.getRequester(req));
      if (!response.success) {
        log.warn(`Leave request rejected â€” ${response.message}`);
        return failedRes(res, response.message, 400);
      }
      log.info('Leave requested successfully');
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error('Unhandled error in requestLeave', error);
      return errorRes(res, error);
    }
  }

  @Get('/my')
  @RequirePermissions('attendance.view')
  async getMyLeaves(@Req() req: Request, @Res() res: Response) {
    const log = this.appLogger.forContext('LeaveController', 'getMyLeaves', {
      ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
    });

    log.info('Request received');
    try {
      const response = await this.leaveService.getMyLeaves(this.getRequester(req));
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error('Unhandled error in getMyLeaves', error);
      return errorRes(res, error);
    }
  }

  @Get('/team')
  @RequirePermissions('attendance.manage')
  async getTeamLeaves(
    @Req() req: Request,
    @Res() res: Response,
    @Query('status') status?: string,
  ) {
    const log = this.appLogger.forContext('LeaveController', 'getTeamLeaves', {
      ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
    });

    log.info('Request received');
    try {
      const response = await this.leaveService.getTeamLeaves(status, this.getRequester(req));
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error('Unhandled error in getTeamLeaves', error);
      return errorRes(res, error);
    }
  }

  @Get('/balance')
  @RequirePermissions('attendance.view')
  async getBalance(@Req() req: Request, @Res() res: Response, @Query('year') year?: string) {
    return this.send(req, res, 'getBalance', () => this.leaveService.getBalance(year, this.getRequester(req)));
  }

  // Approve / reject / revoke: open to attendance.view, but ApprovalsService
  // only lets the person's manager chain, an Admin, or HR (when no manager is
  // set) decide — "the respective manager approves".
  @Post('/:id/approve')
  @RequirePermissions('attendance.view')
  async approveLeave(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: ReviewLeaveDto,
  ) {
    return this.send(req, res, 'approveLeave', () => this.approvals.decideLeave(id, 'approve', body?.review_note, this.getRequester(req)));
  }

  @Post('/:id/reject')
  @RequirePermissions('attendance.view')
  async rejectLeave(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: ReviewLeaveDto,
  ) {
    return this.send(req, res, 'rejectLeave', () => this.approvals.decideLeave(id, 'reject', body?.review_note, this.getRequester(req)));
  }

  @Post('/:id/revoke')
  @RequirePermissions('attendance.view')
  async revokeLeave(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: ReviewLeaveDto,
  ) {
    return this.send(req, res, 'revokeLeave', () => this.approvals.decideLeave(id, 'revoke', body?.review_note, this.getRequester(req)));
  }

  /** The employee cancels their own leave. */
  @Post('/:id/cancel')
  @RequirePermissions('attendance.view')
  async cancelLeave(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.send(req, res, 'cancelLeave', () => this.approvals.cancelOwnLeave(id, this.getRequester(req)));
  }

  private async send(
    req: Request,
    res: Response,
    name: string,
    fn: () => Promise<{ success: boolean; message: string; data?: any; status?: number }>,
  ) {
    const log = this.appLogger.forContext('LeaveController', name, { ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown' });
    try {
      const out = await fn();
      if (!out.success) {
        log.warn(`Rejected: ${out.message}`);
        return failedRes(res, out.message, out.status ?? 400);
      }
      return successRes(res, out.message, out.data);
    } catch (error) {
      log.error(`Unhandled error in ${name}`, error);
      return errorRes(res, error);
    }
  }

  private getRequester(req: Request): LeaveRequester {
    const user = (req as any).user;
    return { userId: user?.user_id, companyId: user?.company_id };
  }
}

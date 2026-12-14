import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AppLogger } from '../../../common/logger/logger.service';
import { errorRes, failedRes, successRes } from '../../../Util/response.util';
import { AuthGuard } from '../../../middlewares/auth.guard';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { ModuleGuard } from '../../../company-modules/module.guard';
import { RequireModule } from '../../../company-modules/require-module.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { HrSetupService } from './hr-setup.service';
import { ApprovalsService } from './approvals.service';
import type { HrRequester } from './hr-data.service';
import {
  CorrectionDto,
  DecideDto,
  EmployeeProfileDto,
  HrSettingsDto,
  LeaveTypeDto,
  LocationDto,
  OfficeDto,
  ShiftDto,
} from './dto/hr.dto';

type Result = { success: boolean; message: string; data?: any; status?: number };
const strict = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true });

/**
 * HR routes of the Attendance add-on.
 *  - attendance.view: read offices/shifts/leave types, location check, punch
 *    fixes, and the approvals inbox + decisions (each decision is checked
 *    against the reporting tree in ApprovalsService, not by permission).
 *  - attendance.manage: change offices, shifts, leave types, the remote rule
 *    and employee profiles.
 */
@UseGuards(AuthGuard, ModuleGuard, PermissionsGuard)
@RequireModule('attendance')
@Controller('attendance')
export class HrController {
  constructor(
    private readonly setup: HrSetupService,
    private readonly approvals: ApprovalsService,
    private readonly appLogger: AppLogger,
  ) {}

  private requester(req: Request): HrRequester {
    const user = (req as any).user;
    return { userId: Number(user?.user_id), companyId: Number(user?.company_id) };
  }

  private async run(req: Request, res: Response, name: string, fn: (r: HrRequester) => Promise<Result>) {
    const log = this.appLogger.forContext('HrController', name, { ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown' });
    try {
      const out = await fn(this.requester(req));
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

  // ── Company HR settings ───────────────────────────────────────────────────

  @Get('/hr-settings')
  @RequirePermissions('attendance.view')
  getHrSettings(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'getHrSettings', (r) => this.setup.getHrSettings(r));
  }

  @Put('/hr-settings')
  @RequirePermissions('attendance.manage')
  @UsePipes(strict)
  updateHrSettings(@Req() req: Request, @Res() res: Response, @Body() body: HrSettingsDto) {
    return this.run(req, res, 'updateHrSettings', (r) => this.setup.updateHrSettings(body, r));
  }

  // ── Offices ───────────────────────────────────────────────────────────────

  @Get('/offices')
  @RequirePermissions('attendance.view')
  listOffices(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'listOffices', (r) => this.setup.listOffices(r));
  }

  @Post('/offices')
  @RequirePermissions('attendance.manage')
  @UsePipes(strict)
  addOffice(@Req() req: Request, @Res() res: Response, @Body() body: OfficeDto) {
    return this.run(req, res, 'addOffice', (r) => this.setup.saveOffice(null, body, r));
  }

  @Put('/offices/:id')
  @RequirePermissions('attendance.manage')
  editOffice(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body(strict) body: OfficeDto) {
    return this.run(req, res, 'editOffice', (r) => this.setup.saveOffice(id, body, r));
  }

  @Delete('/offices/:id')
  @RequirePermissions('attendance.manage')
  removeOffice(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.run(req, res, 'removeOffice', (r) => this.setup.removeOffice(id, r));
  }

  @Post('/location-check')
  @RequirePermissions('attendance.view')
  @UsePipes(strict)
  locationCheck(@Req() req: Request, @Res() res: Response, @Body() body: LocationDto) {
    const point = body.lat !== undefined && body.lng !== undefined ? { lat: body.lat, lng: body.lng, accuracy_m: body.accuracy_m } : null;
    return this.run(req, res, 'locationCheck', (r) => this.setup.locationCheck(point, r));
  }

  // ── Shifts ────────────────────────────────────────────────────────────────

  @Get('/shifts')
  @RequirePermissions('attendance.view')
  listShifts(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'listShifts', (r) => this.setup.listShifts(r));
  }

  @Post('/shifts')
  @RequirePermissions('attendance.manage')
  @UsePipes(strict)
  addShift(@Req() req: Request, @Res() res: Response, @Body() body: ShiftDto) {
    return this.run(req, res, 'addShift', (r) => this.setup.saveShift(null, body, r));
  }

  @Put('/shifts/:id')
  @RequirePermissions('attendance.manage')
  editShift(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body(strict) body: ShiftDto) {
    return this.run(req, res, 'editShift', (r) => this.setup.saveShift(id, body, r));
  }

  @Delete('/shifts/:id')
  @RequirePermissions('attendance.manage')
  removeShift(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.run(req, res, 'removeShift', (r) => this.setup.removeShift(id, r));
  }

  // ── Leave types ───────────────────────────────────────────────────────────

  @Get('/leave-types')
  @RequirePermissions('attendance.view')
  listLeaveTypes(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'listLeaveTypes', (r) => this.setup.listLeaveTypes(r));
  }

  @Post('/leave-types/common')
  @RequirePermissions('attendance.manage')
  addCommonLeaveTypes(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'addCommonLeaveTypes', (r) => this.setup.addCommonLeaveTypes(r));
  }

  @Post('/leave-types')
  @RequirePermissions('attendance.manage')
  @UsePipes(strict)
  addLeaveType(@Req() req: Request, @Res() res: Response, @Body() body: LeaveTypeDto) {
    return this.run(req, res, 'addLeaveType', (r) => this.setup.saveLeaveType(null, body, r));
  }

  @Put('/leave-types/:id')
  @RequirePermissions('attendance.manage')
  editLeaveType(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body(strict) body: LeaveTypeDto) {
    return this.run(req, res, 'editLeaveType', (r) => this.setup.saveLeaveType(id, body, r));
  }

  @Delete('/leave-types/:id')
  @RequirePermissions('attendance.manage')
  removeLeaveType(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.run(req, res, 'removeLeaveType', (r) => this.setup.removeLeaveType(id, r));
  }

  // ── Employees ─────────────────────────────────────────────────────────────

  @Get('/employees')
  @RequirePermissions('attendance.manage')
  listEmployees(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'listEmployees', (r) => this.setup.listEmployees(r));
  }

  @Put('/employees/:userId')
  @RequirePermissions('attendance.manage')
  saveEmployee(
    @Req() req: Request,
    @Res() res: Response,
    @Param('userId', ParseIntPipe) userId: number,
    @Body(strict) body: EmployeeProfileDto,
  ) {
    return this.run(req, res, 'saveEmployee', (r) => this.setup.saveEmployee(userId, body, r));
  }

  // ── Approvals inbox ───────────────────────────────────────────────────────

  @Get('/approvals')
  @RequirePermissions('attendance.view')
  inbox(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'inbox', (r) => this.approvals.inbox(r));
  }

  // ── Punch fixes ───────────────────────────────────────────────────────────

  @Post('/corrections')
  @RequirePermissions('attendance.view')
  @UsePipes(strict)
  requestCorrection(@Req() req: Request, @Res() res: Response, @Body() body: CorrectionDto) {
    return this.run(req, res, 'requestCorrection', (r) => this.approvals.requestCorrection(body, r));
  }

  @Get('/corrections/my')
  @RequirePermissions('attendance.view')
  myCorrections(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'myCorrections', (r) => this.approvals.myCorrections(r));
  }

  @Post('/corrections/:id/cancel')
  @RequirePermissions('attendance.view')
  cancelCorrection(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.run(req, res, 'cancelCorrection', (r) => this.approvals.cancelCorrection(id, r));
  }

  @Post('/corrections/:id/approve')
  @RequirePermissions('attendance.view')
  approveCorrection(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body(strict) body: DecideDto) {
    return this.run(req, res, 'approveCorrection', (r) => this.approvals.decideCorrection(id, 'approve', body?.note, r));
  }

  @Post('/corrections/:id/reject')
  @RequirePermissions('attendance.view')
  rejectCorrection(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body(strict) body: DecideDto) {
    return this.run(req, res, 'rejectCorrection', (r) => this.approvals.decideCorrection(id, 'reject', body?.note, r));
  }

  // ── Remote days ───────────────────────────────────────────────────────────

  @Post('/remote/:id/approve')
  @RequirePermissions('attendance.view')
  approveRemote(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body(strict) body: DecideDto) {
    return this.run(req, res, 'approveRemote', (r) => this.approvals.decideRemote(id, 'approve', body?.note, r));
  }

  @Post('/remote/:id/reject')
  @RequirePermissions('attendance.view')
  rejectRemote(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body(strict) body: DecideDto) {
    return this.run(req, res, 'rejectRemote', (r) => this.approvals.decideRemote(id, 'reject', body?.note, r));
  }
}

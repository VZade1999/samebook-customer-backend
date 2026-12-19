import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AppLogger } from 'src/common/logger/logger.service';
import { ProfileService, ProfileRequester } from './profile.service';
import { errorRes, failedRes, successRes } from 'src/Util/response.util';
import { ChangePasswordDto, UpdateProfileDto } from './dto/updateProfile.dto';
import { AuthGuard } from './../middlewares/auth.guard';

// Self-service only: every route here resolves to the caller's own user row
// (req.user.user_id, set by AuthGuard from the JWT) — there is no viewing or
// editing anyone else's profile here, so no permission gate is needed beyond
// being authenticated.
@UseGuards(AuthGuard)
@Controller('profile')
export class ProfileController {
  constructor(
    private readonly profileService: ProfileService,
    private readonly appLogger: AppLogger,
  ) {}

  @Get('/me')
  async getMyProfile(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'getMyProfile', () => this.profileService.getProfile(this.getRequester(req)));
  }

  @Post('/update')
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async updateMyProfile(@Req() req: Request, @Res() res: Response, @Body() body: UpdateProfileDto) {
    return this.run(req, res, 'updateMyProfile', () =>
      this.profileService.updateProfile(body, this.getRequester(req)),
    );
  }

  @Post('/password')
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async changePassword(@Req() req: Request, @Res() res: Response, @Body() body: ChangePasswordDto) {
    return this.run(req, res, 'changePassword', () =>
      this.profileService.changePassword(body, this.getRequester(req)),
    );
  }

  @Get('/sessions')
  async sessions(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'sessions', () => this.profileService.sessions(this.getRequester(req)));
  }

  @Post('/sessions/end-others')
  async endOthers(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 'endOthers', () => this.profileService.endOtherSessions(this.getRequester(req)));
  }

  @Post('/sessions/:id/end')
  async endOne(@Req() req: Request, @Res() res: Response, @Param('id') id: string) {
    return this.run(req, res, 'endOne', () => this.profileService.endSession(Number(id), this.getRequester(req)));
  }

  private async run(req: Request, res: Response, action: string, fn: () => Promise<any>) {
    const log = this.appLogger.forContext('ProfileController', action, {
      ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
    });
    log.info('Request received');
    try {
      const response = await fn();
      if (!response.success) {
        log.warn(`Rejected — ${response.message}`);
        // 400, not failedRes's default 500: these are "please fix your input" answers.
        return failedRes(res, response.message, 400);
      }
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error(`Unhandled error in ${action}`, error);
      return errorRes(res, error);
    }
  }

  private getRequester(req: Request): ProfileRequester {
    const user = (req as any).user;
    return {
      userId: user?.user_id,
      companyId: user?.company_id,
      refreshToken: (req as any).cookies?.refreshToken,
    };
  }
}

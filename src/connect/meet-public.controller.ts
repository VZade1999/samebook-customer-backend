import { Body, Controller, Get, Headers, Param, Post, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { AppLogger } from 'src/common/logger/logger.service';
import { successRes } from 'src/Util/response.util';
import { ChatCallsService } from './chat-calls.service';
import { ConnectError } from './connect-db';
import { MeetingsService } from './meetings.service';

/**
 * The parts of meetings that work without a SameBook login:
 *  - the guest link: a person outside the company sees the meeting, types
 *    their name and waits in the lobby; once someone in the meeting lets them
 *    in, they join its call. Their secret (from the knock) is their only key,
 *    and their call pass is all the meeting server steps need.
 *  - the relay's reminder wake-up (signed with the shared relay secret).
 */
@Controller('public')
export class MeetPublicController {
  constructor(
    private readonly meetings: MeetingsService,
    private readonly calls: ChatCallsService,
    private readonly appLogger: AppLogger,
  ) {}

  private async send(res: Response, op: string, fn: () => Promise<any>) {
    try {
      return successRes(res, 'OK', await fn());
    } catch (err: any) {
      if (err instanceof ConnectError) return res.status(err.status).json({ success: false, message: err.message, data: null });
      this.appLogger.forContext('MeetPublicController', op).error(`${op} failed`, err);
      return res.status(500).json({ success: false, message: 'Something went wrong. Try again.', data: null });
    }
  }

  @Get('/meet/:token')
  info(@Res() res: Response, @Param('token') token: string) {
    return this.send(res, 'meetInfo', () => this.meetings.publicInfo(token));
  }

  /** A guest asks to join (they wait until someone lets them in). */
  @Post('/meet/:token/knock')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  knock(@Res() res: Response, @Param('token') token: string, @Body() body: any) {
    return this.send(res, 'meetKnock', () => this.meetings.knock(token, body));
  }

  @Post('/meet-guest/status')
  status(@Res() res: Response, @Body() body: any) {
    return this.send(res, 'guestStatus', () => this.meetings.guestStatus(body));
  }

  @Post('/meet-guest/join')
  join(@Res() res: Response, @Body() body: any) {
    return this.send(res, 'guestJoin', () => this.meetings.guestJoin(body));
  }

  @Post('/meet-guest/leave')
  leave(@Res() res: Response, @Body() body: any) {
    return this.send(res, 'guestLeave', () => this.meetings.guestLeave(body));
  }

  @Post('/meet-guest/pass')
  pass(@Res() res: Response, @Body() body: any) {
    return this.send(res, 'guestPass', () => this.meetings.guestPass(body));
  }

  /** A guest's sound and video set-up, passed on to the meeting server. */
  @Post('/meet-guest/media/:op')
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  media(@Res() res: Response, @Param('op') op: string, @Body() body: any) {
    return this.send(res, 'guestMedia', () => this.calls.mediaAsGuest(op, body));
  }

  /** The live relay: "a reminder is due for company N" (Durable Object alarm). */
  @Post('/meetings/due')
  due(@Res() res: Response, @Headers('x-sb-ts') ts: string, @Headers('x-sb-sig') sig: string, @Body() body: any) {
    return this.send(res, 'meetingsDue', () => this.meetings.due(ts, sig, body));
  }
}

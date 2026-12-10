import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AppLogger } from 'src/common/logger/logger.service';
import { successRes } from 'src/Util/response.util';
import { AuthGuard } from 'src/middlewares/auth.guard';
import { ModuleGuard } from 'src/company-modules/module.guard';
import { RequireModule } from 'src/company-modules/require-module.decorator';
import { ChatCallsService } from './chat-calls.service';
import { ChatFilesService } from './chat-files.service';
import { ChatRecordsService } from './chat-records.service';
import { ChatService } from './chat.service';
import { MeetingsService } from './meetings.service';
import { ConnectError } from './connect-db';
import { ConnectSettingsService } from './connect-settings.service';
import { PushService } from './push.service';
import { Actor, CONNECT_MODULE } from './connect.rules';

/** RFC 6266 / 5987 Content-Disposition that survives non-ASCII names. */
const disposition = (type: 'inline' | 'attachment', filename: string) => {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
};

/**
 * Chat & Meetings (the add-on "connect"). Every route needs connect.use (or
 * connect.manage); the services check that and who is in which chat. Chat is
 * chatty — a whole office often shares one IP — so it gets a higher request
 * limit than the app default.
 */
@Controller('connect')
@UseGuards(AuthGuard, ModuleGuard)
@RequireModule(CONNECT_MODULE)
@Throttle({ default: { limit: 600, ttl: 60_000 } })
export class ConnectController {
  constructor(
    private readonly chat: ChatService,
    private readonly files: ChatFilesService,
    private readonly recordCards: ChatRecordsService,
    private readonly calls: ChatCallsService,
    private readonly meetings: MeetingsService,
    private readonly settings: ConnectSettingsService,
    private readonly push: PushService,
    private readonly appLogger: AppLogger,
  ) {}

  private actor(req: Request): Actor {
    const u: any = (req as any).user;
    if (!u?.user_id || !u?.company_id) throw new UnauthorizedException('Please sign in again');
    return { company_id: Number(u.company_id), user_id: Number(u.user_id), permissions: u.permissions || [] };
  }

  private async send(res: Response, op: string, fn: () => Promise<any>, message = 'OK') {
    try {
      const data = await fn();
      return successRes(res, message, data);
    } catch (err: any) {
      if (err instanceof ConnectError) return res.status(err.status).json({ success: false, message: err.message, data: null });
      if (err instanceof UnauthorizedException) throw err;
      // Storage errors carry a status (413 too large, 400 bad part).
      if (err?.status && err.status < 500) return res.status(err.status).json({ success: false, message: err.message, data: null });
      this.appLogger.forContext('ConnectController', op).error(`${op} failed`, err);
      return res.status(500).json({ success: false, message: 'Something went wrong. Try again.', data: null });
    }
  }

  // ── setup ──────────────────────────────────────────────────────────────

  @Get('/live')
  live(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'live', async () => this.chat.liveInfo(this.actor(req)));
  }

  @Get('/people')
  people(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'people', () => this.chat.people(this.actor(req)));
  }

  // ── chats ──────────────────────────────────────────────────────────────

  @Get('/conversations')
  conversations(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'conversations', () => this.chat.conversations(this.actor(req)));
  }

  @Get('/unread')
  unread(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'unread', () => this.chat.unread(this.actor(req)));
  }

  @Get('/search')
  search(@Req() req: Request, @Res() res: Response, @Query() q: any) {
    return this.send(res, 'search', () => this.chat.search(this.actor(req), q));
  }

  // ── calls ──────────────────────────────────────────────────────────────

  @Get('/calls/config')
  callConfig(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'callConfig', async () => this.calls.config(this.actor(req)));
  }

  @Post('/conversations/:id/calls')
  startCall(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'startCall', () => this.calls.start(this.actor(req), id, body), 'Calling');
  }

  @Post('/calls/:id/answer')
  answerCall(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'answerCall', () => this.calls.answer(this.actor(req), id, body));
  }

  @Post('/calls/:id/decline')
  declineCall(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'declineCall', () => this.calls.decline(this.actor(req), id, body));
  }

  @Post('/calls/:id/end')
  endCall(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'endCall', () => this.calls.end(this.actor(req), id, body || {}));
  }

  /** Group calls: start one in a group (or join the one already going). */
  @Post('/conversations/:id/group-calls')
  startGroupCall(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'startGroupCall', () => this.calls.startGroup(this.actor(req), id, body));
  }

  @Post('/calls/:id/join')
  joinGroupCall(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'joinGroupCall', () => this.calls.joinGroup(this.actor(req), id, body));
  }

  @Post('/calls/:id/leave')
  leaveGroupCall(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'leaveGroupCall', () => this.calls.leaveGroup(this.actor(req), id, body || {}));
  }

  @Post('/calls/:id/pass')
  renewCallPass(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'renewCallPass', () => this.calls.renewPass(this.actor(req), id, body || {}));
  }

  /**
   * Group calls: the browser's sound and video set-up, passed on to the
   * meeting server (push / pull / answer / close). No database here; a whole
   * office in one call shares an IP, hence the higher limit.
   */
  @Post('/media/:op')
  @Throttle({ default: { limit: 1500, ttl: 60_000 } })
  media(@Req() req: Request, @Res() res: Response, @Param('op') op: string, @Body() body: any) {
    return this.send(res, 'media', () => this.calls.media(this.actor(req), op, body || {}));
  }

  // ── settings (step 5) ──────────────────────────────────────────────────

  /** May I create groups / schedule meetings? Admins also get the settings and the company's roles. */
  @Get('/settings')
  getSettings(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'getSettings', () => this.settings.view(this.actor(req)));
  }

  @Put('/settings')
  saveSettings(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.send(res, 'saveSettings', () => this.settings.save(this.actor(req), body), 'Settings saved');
  }

  // ── phone notifications (step 5) ───────────────────────────────────────

  /** Are notifications set up on the server (the key to subscribe with), and my devices. */
  @Get('/push')
  pushStatus(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'pushStatus', () => this.push.status(this.actor(req)));
  }

  /** Turn on for this browser: { subscription, device }. */
  @Post('/push')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  pushOn(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.send(res, 'pushOn', () => this.push.subscribe(this.actor(req), body, req.headers['user-agent']), 'Notifications on');
  }

  /** Turn off: { endpoint } for this browser or { id } for one of my devices. */
  @Post('/push/remove')
  pushOff(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.send(res, 'pushOff', () => this.push.unsubscribe(this.actor(req), body), 'Notifications off');
  }

  @Post('/push/test')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  pushTest(@Req() req: Request, @Res() res: Response) {
    return this.send(res, 'pushTest', () => this.push.test(this.actor(req)), 'Test sent');
  }

  // ── meetings (step 4) ──────────────────────────────────────────────────

  /** My meetings in a date range (?from=…&to=…), each repeat as its own entry. */
  @Get('/meetings')
  listMeetings(@Req() req: Request, @Res() res: Response, @Query() q: any) {
    return this.send(res, 'listMeetings', () => this.meetings.list(this.actor(req), q));
  }

  @Post('/meetings')
  createMeeting(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.send(res, 'createMeeting', () => this.meetings.create(this.actor(req), body, req.headers.origin), 'Meeting scheduled');
  }

  @Get('/meetings/:id')
  meeting(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.send(res, 'meeting', () => this.meetings.detail(this.actor(req), id));
  }

  @Patch('/meetings/:id')
  updateMeeting(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'updateMeeting', () => this.meetings.update(this.actor(req), id, body, req.headers.origin), 'Meeting updated');
  }

  @Post('/meetings/:id/cancel')
  cancelMeeting(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.send(res, 'cancelMeeting', () => this.meetings.cancel(this.actor(req), id), 'Meeting cancelled');
  }

  @Post('/meetings/:id/respond')
  respondMeeting(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'respondMeeting', () => this.meetings.respond(this.actor(req), id, body));
  }

  @Put('/meetings/:id/notes')
  meetingNotes(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'meetingNotes', () => this.meetings.saveNotes(this.actor(req), id, body), 'Saved');
  }

  @Post('/meetings/:id/guest-link')
  meetingGuestLink(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'meetingGuestLink', () => this.meetings.setGuestLink(this.actor(req), id, body));
  }

  /** Let a waiting guest in, or not ({ admit: true | false }). */
  @Post('/meetings/:id/guests/:guestId')
  decideGuest(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Param('guestId', ParseIntPipe) guestId: number,
    @Body() body: any,
  ) {
    return this.send(res, 'decideGuest', () => this.meetings.decide(this.actor(req), id, guestId, body));
  }

  // ── business records ───────────────────────────────────────────────────

  /** The "#" picker: quotations, invoices, customers and tasks this person may link. */
  @Get('/records')
  records(@Req() req: Request, @Res() res: Response, @Query() q: any) {
    return this.send(res, 'records', () => {
      const a = this.actor(req);
      this.chat.assertUse(a);
      return this.recordCards.search(a, q);
    });
  }

  /** Cards for the records on messages (?refs=quotation:12,task:5), as this person may see them. */
  @Get('/cards')
  cards(@Req() req: Request, @Res() res: Response, @Query('refs') refs: string, @Query('today') today: string) {
    return this.send(res, 'cards', () => {
      const a = this.actor(req);
      this.chat.assertUse(a);
      return this.recordCards.cards(a, refs, today);
    });
  }

  @Get('/admin/conversations')
  adminConversations(@Req() req: Request, @Res() res: Response, @Query() q: any) {
    return this.send(res, 'adminConversations', () => this.chat.adminConversations(this.actor(req), q));
  }

  @Post('/conversations/direct')
  openDirect(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.send(res, 'openDirect', () => this.chat.openDirect(this.actor(req), body));
  }

  @Post('/conversations/group')
  createGroup(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.send(res, 'createGroup', () => this.chat.createGroup(this.actor(req), body), 'Group created');
  }

  @Get('/conversations/:id')
  conversation(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.send(res, 'conversation', () => this.chat.conversation(this.actor(req), id));
  }

  @Patch('/conversations/:id')
  updateGroup(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'updateGroup', () => this.chat.updateGroup(this.actor(req), id, body), 'Group updated');
  }

  @Post('/conversations/:id/members')
  addMembers(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'addMembers', () => this.chat.addMembers(this.actor(req), id, body), 'Added');
  }

  @Delete('/conversations/:id/members/:userId')
  removeMember(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Param('userId', ParseIntPipe) userId: number,
  ) {
    return this.send(res, 'removeMember', () => this.chat.removeMember(this.actor(req), id, userId), 'Removed');
  }

  @Patch('/conversations/:id/members/:userId')
  setRole(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Param('userId', ParseIntPipe) userId: number,
    @Body() body: any,
  ) {
    return this.send(res, 'setRole', () => this.chat.setRole(this.actor(req), id, userId, body), 'Saved');
  }

  @Patch('/conversations/:id/me')
  setPrefs(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'setPrefs', () => this.chat.setPrefs(this.actor(req), id, body), 'Saved');
  }

  // ── messages ───────────────────────────────────────────────────────────

  @Get('/conversations/:id/messages')
  messages(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Query() q: any) {
    return this.send(res, 'messages', () => this.chat.messages(this.actor(req), id, q));
  }

  @Post('/conversations/:id/messages')
  sendMessage(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'sendMessage', () => this.chat.send(this.actor(req), id, body), 'Sent');
  }

  @Post('/conversations/:id/read')
  markRead(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'markRead', () => this.chat.markRead(this.actor(req), id, body));
  }

  @Patch('/messages/:id')
  edit(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'edit', () => this.chat.edit(this.actor(req), id, body), 'Edited');
  }

  @Delete('/messages/:id')
  remove(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number) {
    return this.send(res, 'remove', () => this.chat.remove(this.actor(req), id), 'Deleted');
  }

  @Post('/messages/:id/reactions')
  react(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.send(res, 'react', () => this.chat.react(this.actor(req), id, body));
  }

  // ── files ──────────────────────────────────────────────────────────────

  @Post('/uploads/presign')
  presign(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.send(res, 'presign', () => this.files.presign(this.actor(req), body));
  }

  /** db/local storage: the browser PUTs raw bytes here (application/octet-stream). */
  @Put('/uploads/:token')
  receive(@Req() req: Request, @Res() res: Response, @Param('token') token: string) {
    // If the upload is refused before its body was read, close the connection
    // (and drain what's left) so the client gets the JSON error, not a reset.
    res.on('finish', () => {
      if (!req.complete) req.resume();
    });
    const original = res.send.bind(res);
    (res as any).send = (body: any) => {
      if (!req.complete && !res.headersSent) res.setHeader('Connection', 'close');
      return original(body);
    };
    const part = typeof req.query.part === 'string' ? req.query.part : undefined;
    return this.send(res, 'receive', () => this.files.receive(this.actor(req), token, req, part), 'Received');
  }

  @Get('/files/:id/link')
  link(@Req() req: Request, @Res() res: Response, @Param('id', ParseIntPipe) id: number, @Query('inline') inline?: string) {
    return this.send(res, 'link', () => this.files.link(this.actor(req), id, inline));
  }

  @Get('/files/:id/download')
  async download(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Query('inline') inline?: string,
    @Query('part') part?: string,
  ) {
    try {
      const d: any = await this.files.download(this.actor(req), id, part);
      if (d.redirect) return res.redirect(302, d.redirect);
      if (d.part) {
        // One 2 MB part of a db-stored file (files never change, so cacheable).
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(d.part.length));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
        return res.end(d.part);
      }
      const asInline = inline === '1' && d.inlineSafe;
      res.setHeader('Content-Type', d.mime);
      res.setHeader('Content-Disposition', disposition(asInline ? 'inline' : 'attachment', d.filename));
      res.setHeader('Content-Length', String(d.size));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox");
      res.setHeader('Cache-Control', 'private, max-age=300');
      d.stream.on('error', (e: any) => {
        this.appLogger.forContext('ConnectController', 'download', { id }).error('stream failed', e);
        if (!res.headersSent) res.status(500).end();
        else res.destroy(e);
      });
      d.stream.pipe(res);
    } catch (err: any) {
      if (err instanceof ConnectError) return res.status(err.status).json({ success: false, message: err.message, data: null });
      if (err instanceof UnauthorizedException) throw err;
      this.appLogger.forContext('ConnectController', 'download').error('download failed', err);
      return res.status(500).json({ success: false, message: 'Something went wrong. Try again.', data: null });
    }
  }
}

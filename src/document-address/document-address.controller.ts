import { Body, Controller, Get, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';

import { AppLogger } from '../common/logger/logger.service';
import { AuthGuard } from '../middlewares/auth.guard';
import { failedRes, successRes } from '../Util/response.util';
import { AddressRequester, AddressResult, DocumentAddressService } from './document-address.service';

// "Add address" — fill in a customer's address where a challan or an invoice
// needs it (also on a quotation that's locked). Who may do it is checked in
// the service: any one of several permissions, which the guard can't express.
@UseGuards(AuthGuard)
@Controller('document-address')
export class DocumentAddressController {
  constructor(
    private readonly addresses: DocumentAddressService,
    private readonly appLogger: AppLogger,
  ) {}

  private requester(req: Request): AddressRequester {
    const user = (req as any).user;
    return {
      companyId: Number(user?.company_id),
      userId: Number(user?.user_id),
      permissions: Array.isArray(user?.permissions) ? user.permissions : [],
    };
  }

  private async handle(req: Request, res: Response, operation: string, fn: () => Promise<AddressResult>) {
    const log = this.appLogger.forContext('DocumentAddressController', operation, {
      ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
    });
    try {
      const result = await fn();
      if (!result.success) {
        log.warn(`Rejected — ${result.message}`);
        return failedRes(res, result.message, result.statusCode ?? 400);
      }
      return successRes(res, result.message, result.data);
    } catch (error) {
      log.error(`Unhandled error in ${operation}`, error);
      return failedRes(res, 'Something went wrong', 500);
    }
  }

  // GET /document-address?quotation_id=12 | challan_id=7 | customer_id=3[&address_id=9]
  @Get('/')
  async load(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, string>) {
    return this.handle(req, res, 'load', () => this.addresses.load(query, this.requester(req)));
  }

  // POST /document-address
  // { quotation_id | challan_id, billing: {...}, shipping: {...} | null (= same as billing) }
  // { customer_id, address_id?, address_type?, address: {...} }
  @Post('/')
  async save(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    return this.handle(req, res, 'save', () => this.addresses.save(body, this.requester(req)));
  }
}

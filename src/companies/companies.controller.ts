import {
  Body,
  Controller,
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
import { AppLogger } from 'src/common/logger/logger.service';
import { CompanyService, CompanyRequester } from './companies.service';
import { errorRes, failedRes, successRes } from 'src/Util/response.util';
import { UpdateCompanyDto } from './dto/updateCompany.dto';
import { AuthGuard } from './../middlewares/auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { InvalidatesCache } from '../common/cache/invalidates-cache';

// Self-service only: every route here resolves to the caller's own company
// (req.user.company_id, set by AuthGuard from the JWT) — there is no
// cross-company listing, creation, or deletion in this app.
@UseGuards(AuthGuard, PermissionsGuard)
@InvalidatesCache('company')
@Controller('companies')
export class CompanyController {
  constructor(
    private readonly companyService: CompanyService,
    private readonly appLogger: AppLogger,
  ) {}

  // "How do you sell?" — read by every screen (it only changes defaults), so
  // any signed-in user of the company can read it; changing it is an admin's.
  @Get('/sales-flow')
  async getSalesFlow(@Req() req: Request, @Res() res: Response) {
    try {
      const response = await this.companyService.getSalesFlow(this.getRequester(req));
      if (!response.success) return failedRes(res, response.message, 404);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  @Put('/sales-flow')
  @RequirePermissions('companies.edit')
  async setSalesFlow(@Req() req: Request, @Res() res: Response, @Body() body: { sales_flow?: unknown }) {
    try {
      const response = await this.companyService.setSalesFlow(this.getRequester(req), body?.sales_flow);
      if (!response.success) return failedRes(res, response.message, 400);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  // "Document design": every quotation, invoice and challan PDF reads it, so any
  // signed-in user of the company can; changing it is a company editor's.
  @Get('/pdf-template')
  async getPdfTemplate(@Req() req: Request, @Res() res: Response) {
    try {
      const response = await this.companyService.getPdfTemplate(this.getRequester(req));
      if (!response.success) return failedRes(res, response.message, 404);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  @Put('/pdf-template')
  @RequirePermissions('companies.edit')
  async setPdfTemplate(@Req() req: Request, @Res() res: Response, @Body() body: { pdf_template?: unknown }) {
    try {
      const response = await this.companyService.setPdfTemplate(this.getRequester(req), body?.pdf_template);
      if (!response.success) return failedRes(res, response.message, 400);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  // "GST on transport": the quotation and invoice editors read it, so any
  // signed-in user of the company can; changing it is a company editor's.
  @Get('/tax-settings')
  async getTaxSettings(@Req() req: Request, @Res() res: Response) {
    try {
      const response = await this.companyService.getTaxSettings(this.getRequester(req));
      if (!response.success) return failedRes(res, response.message, 404);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  @Put('/tax-settings')
  @RequirePermissions('companies.edit')
  async setTaxSettings(@Req() req: Request, @Res() res: Response, @Body() body: { transport_gst?: unknown }) {
    try {
      const response = await this.companyService.setTaxSettings(this.getRequester(req), body);
      if (!response.success) return failedRes(res, response.message, 400);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  // The signature / stamp printed on documents: every PDF reads it, so any
  // signed-in user of the company can; adding, changing or removing it is an editor's.
  @Get('/signature')
  async getSignature(@Req() req: Request, @Res() res: Response) {
    try {
      const response = await this.companyService.getSignature(this.getRequester(req));
      if (!response.success) return failedRes(res, response.message, 404);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  @Put('/signature')
  @RequirePermissions('companies.edit')
  async setSignature(@Req() req: Request, @Res() res: Response, @Body() body: { signature?: unknown }) {
    try {
      const response = await this.companyService.setSignature(this.getRequester(req), body?.signature);
      if (!response.success) return failedRes(res, response.message, response.status ?? 400);
      return successRes(res, response.message, response.data);
    } catch (error) {
      return errorRes(res, error);
    }
  }

  @Get('/details/:id')
  @RequirePermissions('companies.view')
  async companyDetails(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
  ) {
    const log = this.appLogger.forContext(
      'CompanyController',
      'companyDetails',
      {
        ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
        companyId: id,
      },
    );

    log.info('Request received');
    try {
      const response = await this.companyService.getCompanyById(
        id,
        this.getRequester(req),
      );
      if (!response.success) {
        log.warn(`Company details rejected — ${response.message}`);
        return failedRes(res, response.message);
      }
      log.info('Company details response sent successfully');
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error('Unhandled error in companyDetails', error);
      return errorRes(res, error);
    }
  }

  @Get('/:id/addresses')
  @RequirePermissions('companies.view')
  async companyAddresses(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
  ) {
    const log = this.appLogger.forContext(
      'CompanyController',
      'companyAddresses',
      {
        ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
        companyId: id,
      },
    );

    log.info('Request received');
    try {
      const response = await this.companyService.getCompanyAddresses(
        id,
        this.getRequester(req),
      );
      if (!response.success) {
        log.warn(`Company addresses rejected — ${response.message}`);
        return failedRes(res, response.message);
      }
      log.info('Company addresses response sent successfully');
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error('Unhandled error in companyAddresses', error);
      return errorRes(res, error);
    }
  }

  @Get('/:id/locations')
  @RequirePermissions('companies.view')
  async companyLocations(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
  ) {
    const log = this.appLogger.forContext(
      'CompanyController',
      'companyLocations',
      {
        ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
        companyId: id,
      },
    );

    log.info('Request received');
    try {
      const response = await this.companyService.getCompanyLocations(
        id,
        this.getRequester(req),
      );
      if (!response.success) {
        log.warn(`Company locations rejected — ${response.message}`);
        return failedRes(res, response.message);
      }
      log.info('Company locations response sent successfully');
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error('Unhandled error in companyLocations', error);
      return errorRes(res, error);
    }
  }

  @Post('/update-company/:id')
  @RequirePermissions('companies.edit')
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async updateCompany(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UpdateCompanyDto,
  ) {
    const log = this.appLogger.forContext(
      'CompanyController',
      'updateCompany',
      {
        ip: req.ip ?? req.socket?.remoteAddress ?? 'unknown',
        companyId: id,
      },
    );

    log.info('Request received');
    try {
      const response = await this.companyService.updateCompany(
        id,
        body,
        this.getRequester(req),
      );
      if (!response.success) {
        log.warn(`Company update rejected — ${response.message}`);
        return failedRes(res, response.message);
      }
      log.info('Company updated successfully');
      return successRes(res, response.message, response.data);
    } catch (error) {
      log.error('Unhandled error in updateCompany', error);
      return errorRes(res, error);
    }
  }

  private getRequester(req: Request): CompanyRequester {
    const user = (req as any).user;
    return { companyId: user?.company_id };
  }
}

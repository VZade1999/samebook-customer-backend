import { Module } from '@nestjs/common';
import { DocumentAddressController } from './document-address.controller';
import { DocumentAddressService } from './document-address.service';

@Module({
  controllers: [DocumentAddressController],
  providers: [DocumentAddressService],
})
export class DocumentAddressModule {}

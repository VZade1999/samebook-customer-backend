import { Module } from '@nestjs/common';
import { CustomerService } from './customers.service';
import { CustomerController } from './customers.controller';
import { CustomerDirectoryService } from './customer-directory.service';
import { CustomerTypeService } from './customer-type.service';
@Module({
  controllers: [CustomerController],
  providers: [CustomerService, CustomerDirectoryService, CustomerTypeService],
  exports: [CustomerService, CustomerDirectoryService, CustomerTypeService],
})
export class CustomerModule {}

import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PRODUCT_CATALOG } from '../../config/product-catalog';
import { SessionGuard } from '../auth/session.guard';

@ApiTags('Products')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('products')
export class ProductsController {
  @Get()
  list() {
    return PRODUCT_CATALOG;
  }
}

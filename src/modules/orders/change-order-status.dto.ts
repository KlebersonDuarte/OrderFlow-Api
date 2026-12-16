import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

const TARGETS = ['PROCESSING', 'COMPLETED', 'CANCELED'] as const;

export class ChangeOrderStatusDto {
  @ApiProperty({ enum: [...TARGETS] })
  @IsIn(TARGETS)
  status!: (typeof TARGETS)[number];
}

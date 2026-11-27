import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, IsUUID, MaxLength, Min, ValidateIf } from 'class-validator';

function trimmed({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

export class FaqFieldsDto {
  @ApiProperty({ maxLength: 80 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  category!: string;

  @ApiProperty({ maxLength: 240 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(240)
  question!: string;

  @ApiProperty({ maxLength: 2500 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2500)
  answer!: string;

  @ApiPropertyOptional({ maxLength: 600 })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(trimmed)
  @IsString()
  @MaxLength(600)
  keywords?: string;
}

export class CreateFaqDto extends FaqFieldsDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  propertyId!: string;
}

export class UpdateFaqDto extends OmitType(CreateFaqDto, ['propertyId'] as const) {
  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  version!: number;
}

export class SearchFaqDto {
  @ApiProperty({ maxLength: 300 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  query!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  propertyId?: string;
}

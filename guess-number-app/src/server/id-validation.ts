import { BadRequestException } from '@nestjs/common';

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function assertValidId(id: string): string {
  if (typeof id !== 'string' || !SAFE_ID_PATTERN.test(id)) {
    throw new BadRequestException('Invalid ID format');
  }
  return id;
}

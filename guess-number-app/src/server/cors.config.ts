import { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';

export function parseAllowedOrigins(raw?: string): string[] {
  if (!raw) {
    return [];
  }

  const origins = new Set<string>();
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry || entry === '*') {
      continue;
    }

    try {
      const parsed = new URL(entry);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        continue;
      }
      if (parsed.origin && parsed.origin !== 'null') {
        origins.add(parsed.origin);
      }
    } catch {
      // Skip malformed origin entries
    }
  }

  return Array.from(origins);
}

export function buildCorsOptions(raw?: string): CorsOptions {
  return {
    origin: parseAllowedOrigins(raw),
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
  };
}

import http from 'http';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { buildCorsOptions, parseAllowedOrigins } from './cors.config';
import { HealthController } from './health.controller';

function httpRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('cors.config', () => {
  describe('parseAllowedOrigins', () => {
    it('returns an empty array when unset (fail-closed)', () => {
      expect(parseAllowedOrigins(undefined)).toEqual([]);
    });

    it('returns an empty array when empty or whitespace-only', () => {
      expect(parseAllowedOrigins('')).toEqual([]);
      expect(parseAllowedOrigins('   ,  ,  ')).toEqual([]);
    });

    it('parses comma-separated origins, trims whitespace, and strips trailing slashes', () => {
      const raw =
        ' https://alpha.example/ , https://beta.example///,  http://localhost:4200/ , ';
      expect(parseAllowedOrigins(raw)).toEqual([
        'https://alpha.example',
        'https://beta.example',
        'http://localhost:4200',
      ]);
    });

    it('filters out wildcard "*" entries', () => {
      expect(parseAllowedOrigins('*')).toEqual([]);
      expect(parseAllowedOrigins('*, https://safe.example, *')).toEqual([
        'https://safe.example',
      ]);
    });

    it('skips malformed URLs and non-http(s) protocols', () => {
      const raw =
        'not-a-url, ftp://files.example, javascript:alert(1), https://, https://valid.example';
      expect(parseAllowedOrigins(raw)).toEqual(['https://valid.example']);
    });

    it('normalizes casing and strips paths/queries/hashes to canonical origins', () => {
      const raw =
        'HTTPS://Alpha.Example:443/some/path?foo=bar#hash, http://LocalHost:4200/app/';
      expect(parseAllowedOrigins(raw)).toEqual([
        'https://alpha.example',
        'http://localhost:4200',
      ]);
    });

    it('deduplicates origins while preserving order', () => {
      const raw =
        'https://two.example/, https://one.example, HTTPS://TWO.EXAMPLE/extra, https://one.example/';
      expect(parseAllowedOrigins(raw)).toEqual([
        'https://two.example',
        'https://one.example',
      ]);
    });
  });

  describe('buildCorsOptions', () => {
    it('builds fail-closed CORS options with expected methods, headers, and maxAge', () => {
      expect(buildCorsOptions(undefined)).toEqual({
        origin: [],
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        maxAge: 600,
      });
    });

    it('builds allowlist CORS options from raw origins string', () => {
      expect(
        buildCorsOptions('https://one.example/, https://two.example'),
      ).toEqual({
        origin: ['https://one.example', 'https://two.example'],
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        maxAge: 600,
      });
    });
  });

  describe('HTTP middleware integration', () => {
    async function startTestApp(rawAllowedOrigins?: string): Promise<{
      app: INestApplication;
      baseUrl: string;
    }> {
      const moduleRef = await Test.createTestingModule({
        controllers: [HealthController],
      }).compile();

      const app = moduleRef.createNestApplication();
      app.setGlobalPrefix('api');
      app.enableCors(buildCorsOptions(rawAllowedOrigins));
      await app.listen(0, '127.0.0.1');
      const addr = app.getHttpServer().address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      return { app, baseUrl: `http://127.0.0.1:${port}` };
    }

    it('omits Access-Control-Allow-Origin when ALLOWED_ORIGINS is unset while GET /api/health returns 200', async () => {
      const { app, baseUrl } = await startTestApp(undefined);
      try {
        const res = await httpRequest(baseUrl, 'GET', '/api/health', {
          Origin: 'https://one.example',
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect(JSON.parse(res.body)).toEqual(
          expect.objectContaining({ status: 'ok' }),
        );
      } finally {
        await app.close();
      }
    });

    it('returns Access-Control-Allow-Origin, Vary: Origin, and Access-Control-Max-Age: 600 for allowed origins', async () => {
      const { app, baseUrl } = await startTestApp(
        'https://one.example, https://two.example',
      );
      try {
        const getRes = await httpRequest(baseUrl, 'GET', '/api/health', {
          Origin: 'https://one.example',
        });
        expect(getRes.statusCode).toBe(200);
        expect(getRes.headers['access-control-allow-origin']).toBe(
          'https://one.example',
        );
        expect(String(getRes.headers['vary'] || '')).toContain('Origin');

        const optRes = await httpRequest(baseUrl, 'OPTIONS', '/api/health', {
          Origin: 'https://one.example',
          'Access-Control-Request-Method': 'GET',
        });
        expect(optRes.statusCode).toBe(204);
        expect(optRes.headers['access-control-allow-origin']).toBe(
          'https://one.example',
        );
        expect(optRes.headers['access-control-max-age']).toBe('600');
        expect(String(optRes.headers['vary'] || '')).toContain('Origin');
      } finally {
        await app.close();
      }
    });

    it('omits Access-Control-Allow-Origin for suffix-spoofed origin', async () => {
      const { app, baseUrl } = await startTestApp('https://one.example');
      try {
        const getRes = await httpRequest(baseUrl, 'GET', '/api/health', {
          Origin: 'https://one.example.evil.com',
        });
        expect(getRes.statusCode).toBe(200);
        expect(getRes.headers['access-control-allow-origin']).toBeUndefined();

        const optRes = await httpRequest(baseUrl, 'OPTIONS', '/api/health', {
          Origin: 'https://one.example.evil.com',
          'Access-Control-Request-Method': 'GET',
        });
        expect(optRes.headers['access-control-allow-origin']).toBeUndefined();
      } finally {
        await app.close();
      }
    });
  });
});

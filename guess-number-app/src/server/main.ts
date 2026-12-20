import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { buildCorsOptions } from './cors.config';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.setGlobalPrefix('api');
  app.enableCors(buildCorsOptions(process.env['ALLOWED_ORIGINS']));
  app.enableShutdownHooks();

  const port = process.env['PORT'] || 8080;
  await app.listen(port, '0.0.0.0');
  console.log(`Server running on 0.0.0.0:${port}`);
}
bootstrap();

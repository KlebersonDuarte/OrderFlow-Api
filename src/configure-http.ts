import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { HttpErrorFilter, logRequest } from './common/http-logging';

export function configureHttp(app: INestApplication) {
  app.setGlobalPrefix('api');
  app.use(logRequest);
  app.useGlobalFilters(new HttpErrorFilter(app.getHttpAdapter()));
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('OrderFlow API')
    .setDescription('REST API for order management and asynchronous notifications.')
    .setVersion('0.1.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'Opaque' })
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document, { useGlobalPrefix: true });
}

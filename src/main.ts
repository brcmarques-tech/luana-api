import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // atrás de 1 proxy (Render): req.ip = último X-Forwarded-For, o que o proxy acrescenta
  app.getHttpAdapter().getInstance().set('trust proxy', 1);

  app.enableCors({
    origin: [
      'https://luana-1-ano.onrender.com',
      'https://luana.bcmtech.com.br',
      'http://localhost:8080',
      'http://127.0.0.1:8080',
      'http://localhost:8081',
      'http://localhost:8090',
      'http://localhost:3000',
    ],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
  });

  // SIGTERM do Render: a fila do chat grava o que falta antes de desligar
  app.enableShutdownHooks();

  const port = process.env.PORT ?? 3003;
  await app.listen(port);
  console.log(`luana-api rodando na porta ${port}`);
}

bootstrap();

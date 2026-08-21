import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Enable CORS for the admin frontend
  app.enableCors({
    origin: ['http://localhost:3001', 'http://localhost:3000'],
    credentials: true,
  });

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const port = process.env.PORT ?? 4000;
  await app.listen(port);

  // Call analysis requests run synchronously and can take 1-3 minutes for long
  // recordings (transcription + per-parameter LLM scoring); the default 2-minute
  // Node server timeout is too tight for slower calls.
  //
  // Raised from 5 to 10 minutes when acoustic analysis was added. Measured on this
  // hardware, librosa's pYIN pitch tracker runs at ~0.25x realtime, so the acoustic
  // DSP alone costs roughly 85s for a 5-minute recording and ~170s for a 10-minute
  // one. It runs concurrently with the LLM scoring, so the marginal cost is smaller
  // than that — but 5 minutes total left too little headroom.
  //
  // Note that any reverse proxy in front of this (nginx proxy_read_timeout, a cloud
  // load balancer's idle timeout) will usually cut the connection before Node does,
  // and needs raising to match. The real fix is moving analysis to a background job;
  // there is no queue or worker in this codebase yet.
  const server = app.getHttpServer();
  server.setTimeout(10 * 60 * 1000);

  // `setTimeout` above only bounds socket inactivity once a request is being
  // handled. Node also enforces its own `requestTimeout` (default 5 minutes)
  // on how long it will wait to receive the *entire* request — headers and
  // body — independent of the timeout above. A large audio upload on a slow
  // connection can still be mid-flight past that default, and Node will cut
  // the connection before the full multipart body arrives. Busboy then sees
  // the stream end without its closing boundary and reports "Unexpected end
  // of form" (surfaced by Nest as `Multipart: Unexpected end of form`), which
  // looks like a parsing bug but is really a premature disconnect. Raise it
  // to match so slow-but-otherwise-valid uploads aren't cut off mid-body.
  server.requestTimeout = 10 * 60 * 1000;

  console.log(`LinearLens API running on http://localhost:${port}`);
}

bootstrap();

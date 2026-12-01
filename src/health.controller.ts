import { Controller, Get } from '@nestjs/common';

// ping do UptimeRobot: mantém o Render acordado sem acordar o banco
@Controller('health')
export class HealthController {
  @Get()
  health() {
    return { ok: true };
  }
}

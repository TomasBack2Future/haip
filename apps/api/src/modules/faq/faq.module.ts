import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ConnectFaqController, FaqController } from './faq.controller';
import { FaqRagService } from './faq-rag.service';
import { FaqService } from './faq.service';

@Module({
  imports: [AuthModule],
  controllers: [FaqController, ConnectFaqController],
  providers: [FaqService, FaqRagService],
  exports: [FaqService],
})
export class FaqModule {}

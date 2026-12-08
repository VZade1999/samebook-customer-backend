import { Inject, Module } from '@nestjs/common';
import { DriveStorage, driveStorage } from '../features/drive/drive.storage';
import { ChatCallsService } from './chat-calls.service';
import { ChatFilesService } from './chat-files.service';
import { ChatRecordsService } from './chat-records.service';
import { ChatService } from './chat.service';
import { ConnectController } from './connect.controller';
import { ConnectDb } from './connect-db';
import { RealtimeService } from './realtime.service';

/**
 * Chat & Meetings — the add-on "connect": chats, groups, files, reactions,
 * read ticks, search, and quotation / invoice / customer / task cards
 * (ChatRecordsService). Live delivery goes through a Cloudflare Worker
 * (RealtimeService); the database is always the truth. Files share Drive's
 * storage. The logger, notifications and the add-on guard are global.
 */
@Module({
  controllers: [ConnectController],
  providers: [ConnectDb, ChatService, ChatFilesService, ChatRecordsService, ChatCallsService, RealtimeService, { provide: DriveStorage, useValue: driveStorage }],
  exports: [ChatService, RealtimeService],
})
export class ConnectModule {
  constructor(@Inject('DATABASE_CONNECTION') dbProvider: any) {
    // Chat files work even if the Drive add-on module is ever left out.
    driveStorage.useDatabase(dbProvider.sequelize);
  }
}

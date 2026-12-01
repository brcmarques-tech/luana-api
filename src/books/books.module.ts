import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { Book } from './book.entity';
import { BookEntry } from './book-entry.entity';
import { BookSession } from './book-session.entity';
import { BookNote } from './book-note.entity';
import { BookNoteComment } from './book-note-comment.entity';
import { BookGoal } from './book-goal.entity';
import { BooksService } from './books.service';
import { BookSearchService } from './book-search.service';
import { BooksController } from './books.controller';

// livros do casal: estante, sessões, notas, metas (usa auth, storage e socket do chat)
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([Book, BookEntry, BookSession, BookNote, BookNoteComment, BookGoal])],
  providers: [BooksService, BookSearchService],
  controllers: [BooksController],
})
export class BooksModule {}

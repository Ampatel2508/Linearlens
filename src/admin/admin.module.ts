import { Module } from '@nestjs/common';
import { UsersModule } from './users/users.module';
import { WorkspacesModule } from './workspaces/workspaces.module';

@Module({
  imports: [UsersModule, WorkspacesModule],
})
export class AdminModule {}

ALTER TABLE `account_import` ADD `cleanup_kept_at` integer;--> statement-breakpoint
ALTER TABLE `user` ADD `export_read` text;--> statement-breakpoint
ALTER TABLE `user` ADD `cleanup_kept_at` integer;
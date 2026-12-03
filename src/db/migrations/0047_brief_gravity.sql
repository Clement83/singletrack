CREATE TABLE `account_import` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`source_actor_url` text NOT NULL,
	`export_url` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`progress` text DEFAULT '{}' NOT NULL,
	`error` text,
	`heartbeat_at` integer,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_import_user_source_idx` ON `account_import` (`user_id`,`source_actor_url`);--> statement-breakpoint
CREATE TABLE `account_import_item` (
	`id` text PRIMARY KEY NOT NULL,
	`import_id` text NOT NULL,
	`kind` text NOT NULL,
	`source_id` text NOT NULL,
	`local_id` text NOT NULL,
	FOREIGN KEY (`import_id`) REFERENCES `account_import`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_import_item_idx` ON `account_import_item` (`import_id`,`kind`,`source_id`);
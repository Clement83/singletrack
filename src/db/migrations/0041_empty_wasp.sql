CREATE TABLE `account_duplicate` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`remote_actor_id` text NOT NULL,
	`domain` text NOT NULL,
	`state` text DEFAULT 'new' NOT NULL,
	`detected_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`remote_actor_id`) REFERENCES `remote_actor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_duplicate_user_actor_idx` ON `account_duplicate` (`user_id`,`remote_actor_id`);--> statement-breakpoint
CREATE TABLE `remote_actor_dup_id` (
	`remote_actor_id` text PRIMARY KEY NOT NULL,
	`dup_id` text NOT NULL,
	FOREIGN KEY (`remote_actor_id`) REFERENCES `remote_actor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `remote_actor_dup_id_idx` ON `remote_actor_dup_id` (`dup_id`);--> statement-breakpoint
ALTER TABLE `user` ADD `dup_id` text;--> statement-breakpoint
ALTER TABLE `user` ADD `dup_id_email` text;
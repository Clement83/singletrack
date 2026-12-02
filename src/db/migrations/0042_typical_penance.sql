CREATE TABLE `account_move_challenge` (
	`user_id` text PRIMARY KEY NOT NULL,
	`actor_url` text NOT NULL,
	`address` text NOT NULL,
	`code_hash` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `user` ADD `moved_to` text;--> statement-breakpoint
ALTER TABLE `user` ADD `moved_at` integer;